import { DB_TABLES_SCHEMA, Text } from 'umbot';
import type { IAppDB, IDbTableSchema, IModelRes, IQuery, IQueryData, TQueryCb } from 'umbot';
import { BaseDbAdapter } from 'umbot/plugins';
import Redis from 'ioredis';
import type { RedisOptions } from 'ioredis';
import { buildTableKeys, indexKeyHash, keyValueToString, rowKeyHash } from './keys';
import type { ITableKeys } from './keys';
import {
    collectIndexKeys,
    findIndexPrefix,
    isReservedField,
    matchesRow,
    QueryValidationError,
    scalarEquals,
    ttlExpireAt,
    validateWhere,
} from './query';
import type {
    IRedisAdapterConfig,
    IRedisClient,
    IRedisDbInfo,
    IRedisOptions,
    IRedisTransaction,
} from './types';

/** Сколько ждать подключения по умолчанию, мс. */
const DEFAULT_CONNECT_TIMEOUT = 10_000;
/** Ограничение одной команды по умолчанию, мс. */
const DEFAULT_COMMAND_TIMEOUT = 5_000;
/** Префикс ключей по умолчанию. */
const DEFAULT_PREFIX = 'umbot';
/** Сколько участников множества запрашивать за один SSCAN. */
const SCAN_COUNT = 200;
/** Сколько строк читать одним MULTI. */
const READ_BATCH = 100;
/** Сколько раз повторять транзакцию после конфликта WATCH. */
const WATCH_RETRIES = 3;
/** Как часто писать в лог повторяющиеся ошибки соединения, мс. */
const ERROR_LOG_INTERVAL = 5_000;
/** Сколько истёкших TTL-строк убирать за одну очистку. */
const EXPIRED_CLEANUP_BATCH = 100;

/**
 * Описание таблицы, нужное адаптеру: префиксы индексов и правило TTL.
 */
interface ITableMeta {
    /** Все префиксы объявленных индексов */
    prefixes: readonly (readonly string[])[];
    /** Правило автоматического удаления строк */
    ttl?: { readonly field: string; readonly seconds: number };
}

/** Таблица без схемы: строки ищутся полным перебором. */
const EMPTY_META: ITableMeta = { prefixes: [] };

/**
 * Результат подготовки одного поля: значение или причина отказа.
 */
type TPreparedField = { ok: true; value: unknown } | { ok: false; reason: string };

/**
 * Приводит параметры конструктора к `IAppDB`, который принимает базовый класс.
 *
 * @param config Параметры адаптера
 * @returns Параметры для `BaseDbAdapter` или `undefined`
 */
function toAppDb(config?: IRedisAdapterConfig): IAppDB | undefined {
    if (!config) {
        return undefined;
    }
    const db: IAppDB = {
        host: config.host ?? '',
        database: config.database === undefined ? '' : String(config.database),
    };
    if (config.user !== undefined) {
        db.user = config.user;
    }
    if (config.pass !== undefined) {
        db.pass = config.pass;
    }
    if (config.options !== undefined) {
        db.options = config.options as unknown as Record<string, unknown>;
    }
    return db;
}

/**
 * Оборачивает одиночный ключ в асинхронный итератор — общий вид источника
 * строк для точечной выборки по ключу и перебора множества.
 * @param key Ключ строки
 */
async function* singleKey(key: string): AsyncGenerator<string> {
    yield key;
}

/**
 * Ограничивает ожидание операции.
 *
 * @param promise Операция
 * @param timeoutMs Предел в миллисекундах
 * @param action Что ждём — попадёт в текст ошибки
 * @returns Результат операции
 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, action: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`Redis: ${action} не завершилось за ${timeoutMs} мс.`));
        }, timeoutMs);
        // Таймер не должен держать процесс при штатной остановке.
        timer.unref();
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error: unknown) => {
                clearTimeout(timer);
                reject(error instanceof Error ? error : new Error(String(error)));
            },
        );
    });
}

/**
 * Проверяет, что значение можно записать в Redis как JSON.
 *
 * `JSON.stringify` молча превращает `NaN` и `Infinity` в `null`, а `bigint`
 * роняет запись — такие значения отклоняются до команды.
 *
 * @param value Проверяемое значение
 * @param depth Текущая глубина вложенности
 * @returns true, если значение сериализуется без потерь
 */
function isEncodable(value: unknown, depth = 0): boolean {
    if (value === null) {
        return true;
    }
    switch (typeof value) {
        case 'string':
        case 'boolean':
            return true;
        case 'number':
            return Number.isFinite(value);
        case 'object': {
            if (depth > 20) {
                return false;
            }
            if (value instanceof Date) {
                return Number.isFinite(value.getTime());
            }
            if (Array.isArray(value)) {
                // Цикл, а не every: дырки в разреженном массиве every пропускает,
                // а JSON.stringify превратил бы их в null.
                for (let index = 0; index < value.length; index++) {
                    if (!isEncodable(value[index], depth + 1)) {
                        return false;
                    }
                }
                return true;
            }
            const prototype = Object.getPrototypeOf(value);
            if (prototype !== Object.prototype && prototype !== null) {
                return false;
            }
            return Object.values(value as Record<string, unknown>).every(
                (item) => item === undefined || isEncodable(item, depth + 1),
            );
        }
        default:
            return false;
    }
}

/**
 * Сериализует значение поля.
 * @param value Значение
 * @returns JSON-строка
 * @throws TypeError Если значение не сериализуется
 */
function encodeValue(value: unknown): string {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
        throw new TypeError('RedisAdapter: значение поля не сериализуется в JSON.');
    }
    return encoded;
}

/**
 * Текст ошибки для лога и поля `error`.
 * @param error Исключение
 */
function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Нормализует описание таблицы: раскладывает индексы на префиксы.
 *
 * Префиксы хранятся все, поэтому запрос по левой части составного индекса
 * (`platform` из `platform + conversationId + at`) тоже находит строки.
 *
 * @param table Описание таблицы от umbot
 * @returns Описание для адаптера
 */
function normalizeTableSchema(table: IDbTableSchema): ITableMeta {
    const prefixes: string[][] = [];
    const seen = new Set<string>();
    for (const index of table.indexes ?? []) {
        const fields = index.filter(
            (field) => typeof field === 'string' && field.length > 0 && !isReservedField(field),
        );
        for (let length = 1; length <= fields.length; length++) {
            const prefix = fields.slice(0, length);
            const id = JSON.stringify(prefix);
            if (!seen.has(id)) {
                seen.add(id);
                prefixes.push(prefix);
            }
        }
    }
    const ttl = table.ttl;
    if (
        ttl &&
        typeof ttl.field === 'string' &&
        ttl.field.length > 0 &&
        !isReservedField(ttl.field) &&
        Number.isFinite(ttl.seconds) &&
        ttl.seconds >= 0
    ) {
        return { prefixes, ttl: { field: ttl.field, seconds: ttl.seconds } };
    }
    return { prefixes };
}

/**
 * Адаптер umbot для Redis.
 *
 * Хранит строки таблиц в хешах, а списки строк и вторичные индексы — в
 * множествах. Каждая таблица получает собственный хеш-тег Redis Cluster, поэтому
 * `WATCH`/`MULTI` работают и в кластере. Значения полей лежат в JSON: числа,
 * логические значения и `null` возвращаются с исходным типом.
 *
 * Свойства:
 * - составной ключ (`userId` + `platform`) — атомарная вставка через `WATCH`/`MULTI`,
 *   занятый ключ отклоняется, а не перезаписывается;
 * - вторичные индексы из `IDbTableSchema` поддерживаются при записи и
 *   пересобираются, если объявление индекса изменилось;
 * - TTL из `table.ttl` ставится через `PEXPIREAT`: строку удаляет сам Redis;
 * - `_update` и `_remove` принимают полный фильтр, а не только первичный ключ;
 * - ошибки не бросаются: чтение возвращает `{ status: false, error }`, запись — `false`.
 *
 * @example
 * ```ts
 * import { Bot } from 'umbot';
 * import { TelegramAdapter } from 'umbot/plugins';
 * import { RedisAdapter } from 'umbot-redis-adapter';
 *
 * const bot = new Bot()
 *     .use(new TelegramAdapter())
 *     .use(new RedisAdapter({ host: '127.0.0.1', options: { port: 6379 } }))
 *     .setAppConfig({});
 * ```
 *
 * @group Адаптеры баз данных
 */
export class RedisAdapter extends BaseDbAdapter<IRedisDbInfo> {
    /**
     * Формат базы данных.
     */
    dbFormat: string = 'redis';

    /** Клиент Redis; null — подключения нет. */
    #client: IRedisClient | null = null;
    /** Клиент создан адаптером (его нужно закрывать) или передан приложением. */
    #ownsClient = false;
    /** Общий промис идущего connect(): конкурентные вызовы делят один результат. */
    #connectInFlight: Promise<boolean> | null = null;
    /** Префикс ключей, зафиксированный на момент подключения. */
    #prefix = DEFAULT_PREFIX;
    /** Схемы таблиц: префиксы индексов и TTL. */
    #schemas = new Map<string, ITableMeta>();
    /** Кэш имён ключей по таблице. */
    #keyCache = new Map<string, ITableKeys>();
    /** Обработчик ошибок клиента: без него событие error завершает процесс. */
    #errorListener: ((error: Error) => void) | null = null;
    /** Время последней записи ошибки соединения в лог. */
    #lastErrorLogAt = 0;

    /**
     * @param config Параметры подключения. Без них адрес берётся из
     *   `appConfig.db` или переменной окружения `REDIS_URL`.
     */
    constructor(config?: IRedisAdapterConfig) {
        super(toAppDb(config));
        // Встроенные таблицы известны до первого ensureSchema: индексы нужны
        // уже при вставке, а фреймворк вызывает схему только после connect().
        for (const table of DB_TABLES_SCHEMA) {
            this.#schemas.set(table.tableName, normalizeTableSchema(table));
        }
    }

    /**
     * Опции адаптера: сначала из конструктора, затем из `appConfig.db.options`.
     * @returns Опции
     */
    #options(): IRedisOptions {
        const source = this._dbOptions?.options ?? this._appContext.appConfig.db?.options;
        return (source ?? {}) as IRedisOptions;
    }

    /**
     * Возвращает положительный числовой таймаут из опций.
     * @param name Имя опции
     * @param fallback Значение по умолчанию
     */
    #timeout(name: 'connectTimeout' | 'commandTimeout', fallback: number): number {
        const raw = this.#options()[name];
        const value = typeof raw === 'string' ? Number(raw) : raw;
        return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
    }

    /**
     * Префикс ключей из опций.
     */
    #prefixFromOptions(): string {
        const value = this.#options().prefix;
        return typeof value === 'string' && value.trim() !== '' ? value.trim() : DEFAULT_PREFIX;
    }

    /**
     * Имена ключей таблицы (с кэшем).
     * @param tableName Имя таблицы
     */
    #keys(tableName: string): ITableKeys {
        const cached = this.#keyCache.get(tableName);
        if (cached) {
            return cached;
        }
        const keys = buildTableKeys(this.#prefix, tableName);
        this.#keyCache.set(tableName, keys);
        return keys;
    }

    /**
     * Схема таблицы.
     * @param tableName Имя таблицы
     */
    #meta(tableName: string): ITableMeta {
        return this.#schemas.get(tableName) ?? EMPTY_META;
    }

    /**
     * Полные ключи множеств вторичных индексов для строки.
     * @param tableName Имя таблицы
     * @param row Строка
     */
    #indexKeys(tableName: string, row: Record<string, unknown>): string[] {
        const keys = this.#keys(tableName);
        return collectIndexKeys(this.#meta(tableName).prefixes, row).map((hash) =>
            keys.index(hash),
        );
    }

    /**
     * Клиент или ошибка, если подключения нет.
     * @throws Error Если `connect()` не выполнялся или завершился неудачей
     */
    #requireClient(): IRedisClient {
        if (!this.#client) {
            throw new Error('RedisAdapter: нет подключения к базе данных.');
        }
        return this.#client;
    }

    /**
     * Разбирает адрес и опции подключения.
     *
     * Порядок: готовый клиент, `options.connectionString`, `host` со схемой,
     * явные `host` + `port`, затем переменная `REDIS_URL`. Явная конфигурация
     * важнее окружения: иначе `host` из конструктора молча игнорировался бы.
     *
     * @returns Готовый клиент, URL, конфигурация ioredis или текст ошибки
     */
    #resolveTarget():
        | { client: IRedisClient }
        | { url: string; options: RedisOptions }
        | { config: RedisOptions }
        | { error: string } {
        const options = this.#options();
        if (options.client) {
            return { client: options.client };
        }
        const driverOptions = this.#driverOptions();
        const connectionString =
            typeof options.connectionString === 'string' ? options.connectionString.trim() : '';
        if (connectionString) {
            return { url: connectionString, options: driverOptions };
        }
        const host = this.#host();
        if (/^(redis|rediss|unix):\/\//i.test(host)) {
            return { url: host, options: driverOptions };
        }
        if (host) {
            return this.#buildConfig(host, driverOptions);
        }
        const envUrl = process.env.REDIS_URL;
        if (typeof envUrl === 'string' && envUrl.trim() !== '') {
            return { url: envUrl.trim(), options: driverOptions };
        }
        return {
            error:
                'RedisAdapter: не задан адрес Redis. Укажите host, options.connectionString ' +
                'или переменную REDIS_URL.',
        };
    }

    /**
     * Адрес сервера из параметров и конфигурации приложения.
     */
    #host(): string {
        return (this._dbOptions?.host || this._appContext.appConfig.db?.host || '').trim();
    }

    /**
     * Общие опции ioredis: таймауты, повторы и TLS.
     */
    #driverOptions(): RedisOptions {
        const options = this.#options();
        const driverOptions: RedisOptions = {
            lazyConnect: true,
            connectTimeout: this.#timeout('connectTimeout', DEFAULT_CONNECT_TIMEOUT),
            commandTimeout: this.#timeout('commandTimeout', DEFAULT_COMMAND_TIMEOUT),
            maxRetriesPerRequest: this.#maxRetries(),
        };
        if (options.tls !== undefined) {
            driverOptions.tls = options.tls as RedisOptions['tls'];
        }
        return driverOptions;
    }

    /**
     * Собирает конфигурацию ioredis для подключения по host и port.
     * @param host Адрес сервера
     * @param base Общие опции драйвера
     */
    #buildConfig(host: string, base: RedisOptions): { config: RedisOptions } | { error: string } {
        const options = this.#options();
        const port = this.#port(options.port);
        if (port === null) {
            return { error: 'RedisAdapter: порт Redis должен быть числом от 1 до 65535.' };
        }
        const config: RedisOptions = { ...base, host, port };
        const appDb = this._appContext.appConfig.db;
        const user = this._dbOptions?.user || appDb?.user;
        if (user !== undefined && user !== '') {
            config.username = user;
        }
        const pass = this._dbOptions?.pass || appDb?.pass;
        if (pass !== undefined && pass !== '') {
            config.password = pass;
        }
        const rawDatabase = this._dbOptions?.database ?? appDb?.database;
        const database = rawDatabase === undefined ? '' : String(rawDatabase).trim();
        const dbIndex = this.#databaseIndex(database);
        if (dbIndex === null) {
            return { error: 'RedisAdapter: номер базы данных Redis должен быть целым числом.' };
        }
        if (dbIndex !== undefined) {
            config.db = dbIndex;
        }
        return { config };
    }

    /**
     * Сколько повторов команды при обрыве связи.
     */
    #maxRetries(): number {
        const raw = this.#options().maxRetriesPerRequest;
        const value = typeof raw === 'string' ? Number(raw) : raw;
        return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 3;
    }

    /**
     * Проверяет порт из опций.
     * @param value Значение опции
     * @returns Порт или null при ошибке
     */
    #port(value: unknown): number | null {
        if (value === undefined) {
            return 6379;
        }
        const port = typeof value === 'string' ? Number(value) : value;
        if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535) {
            return port;
        }
        return null;
    }

    /**
     * Проверяет номер базы Redis.
     * @param value Строка из конфигурации
     * @returns Номер базы, `undefined` — не задан, `null` — ошибка
     */
    #databaseIndex(value: string): number | undefined | null {
        if (value === '') {
            return undefined;
        }
        const index = Number(value);
        if (!Number.isInteger(index) || index < 0) {
            return null;
        }
        return index;
    }

    /**
     * Создаёт клиент ioredis.
     * @param target Результат разбора адреса
     */
    #createClient(
        target: { url: string; options: RedisOptions } | { config: RedisOptions },
    ): IRedisClient {
        const client =
            'url' in target ? new Redis(target.url, target.options) : new Redis(target.config);
        return client;
    }

    /**
     * Подписывает клиент на ошибки.
     *
     * Без обработчика событие `error` у EventEmitter завершает процесс, а
     * ioredis шлёт его при каждом обрыве связи.
     *
     * @param client Клиент
     */
    #attachErrorHandler(client: IRedisClient): void {
        if (!this.#errorListener) {
            this.#errorListener = (error: Error): void => {
                const now = Date.now();
                // ioredis повторяет подключение по кругу: без ограничения лог
                // заполняется одинаковыми сообщениями.
                if (now - this.#lastErrorLogAt < ERROR_LOG_INTERVAL) {
                    return;
                }
                this.#lastErrorLogAt = now;
                this._saveLog(`Ошибка соединения: ${getErrorMessage(error)}`);
            };
        }
        client.on('error', this.#errorListener);
    }

    /**
     * Отписывает клиент от ошибок.
     *
     * Сбой отписки не должен ломать destroy(): клиент мог быть закрыт другим
     * кодом, а подменённый клиент — не поддерживать `off`.
     *
     * @param client Клиент
     */
    #detachErrorHandler(client: IRedisClient): void {
        if (!this.#errorListener) {
            return;
        }
        try {
            client.off?.('error', this.#errorListener);
        } catch {
            // Клиент уже закрыт или не поддерживает off — отписываться не от чего.
        }
    }

    /**
     * Проверяет подключение и создаёт клиент, если его нет.
     *
     * Конкурентные вызовы делят один промис. Повторный вызов закрывает
     * прежнее подключение, созданное адаптером.
     *
     * @returns true, если Redis отвечает на PING
     */
    public connect(): Promise<boolean> {
        if (this.#connectInFlight) {
            return this.#connectInFlight;
        }
        const inFlight = this.#doConnect();
        this.#connectInFlight = inFlight;
        return inFlight.finally(() => {
            if (this.#connectInFlight === inFlight) {
                this.#connectInFlight = null;
            }
        });
    }

    /**
     * Тело `connect()` без дедупликации.
     */
    async #doConnect(): Promise<boolean> {
        let client: IRedisClient | null = null;
        let owns = false;
        try {
            const target = this.#resolveTarget();
            if ('error' in target) {
                this._saveLog(target.error);
                return false;
            }
            await this.#closeClient();
            const prefix = this.#prefixFromOptions();
            if (prefix !== this.#prefix) {
                this.#prefix = prefix;
                this.#keyCache.clear();
            }
            if ('client' in target) {
                client = target.client;
            } else {
                client = this.#createClient(target);
                owns = true;
            }
            this.#attachErrorHandler(client);
            const connectTimeout = this.#timeout('connectTimeout', DEFAULT_CONNECT_TIMEOUT);
            const commandTimeout = this.#timeout('commandTimeout', DEFAULT_COMMAND_TIMEOUT);
            // ioredis отклоняет повторный connect() в состоянии connecting/ready,
            // поэтому зовём его только у ещё не начавшего подключаться клиента.
            if (client.status === 'wait' || client.status === undefined) {
                await withTimeout(client.connect(), connectTimeout, 'подключение');
            }
            await withTimeout(client.ping(), commandTimeout, 'проверка PING');
            this.#client = client;
            this.#ownsClient = owns;
            const databaseInfo = (this._appContext.database.databaseInfo ??= {});
            // В databaseInfo публикуем полноценный клиент ioredis: приложение
            // может выполнять через него любые команды. При подмене клиента
            // это переданный объект с тем же контрактом.
            databaseInfo.redisClient = client as unknown as Redis;
            this.#lastErrorLogAt = 0;
            this._appContext.log('Redis: подключение установлено');
            return true;
        } catch (error) {
            this._saveLog('Не удалось подключиться к базе данных', error);
            if (client) {
                this.#detachErrorHandler(client);
                if (owns) {
                    await this.#disconnectClient(client);
                }
            }
            return false;
        }
    }

    /**
     * Закрывает текущее подключение.
     *
     * Клиент, переданный приложением через `options.client`, не закрывается:
     * им может пользоваться другой код.
     */
    async #closeClient(): Promise<void> {
        const client = this.#client;
        this.#client = null;
        const databaseInfo = this._appContext.database.databaseInfo;
        if (databaseInfo) {
            delete databaseInfo.redisClient;
        }
        if (!client) {
            return;
        }
        this.#detachErrorHandler(client);
        if (!this.#ownsClient) {
            this.#ownsClient = false;
            return;
        }
        this.#ownsClient = false;
        await this.#disconnectClient(client);
    }

    /**
     * Закрывает клиент, созданный адаптером.
     * @param client Клиент
     */
    async #disconnectClient(client: IRedisClient): Promise<void> {
        try {
            await withTimeout(
                Promise.resolve(client.quit()),
                this.#timeout('commandTimeout', DEFAULT_COMMAND_TIMEOUT),
                'закрытие подключения',
            );
        } catch (error) {
            // quit() не работает на уже потерянном соединении — закрываем сразу.
            try {
                client.disconnect();
            } catch {
                // Клиент мог быть закрыт другим кодом — destroy() не должен падать.
            }
            this._appContext.logWarn(
                `Redis: подключение закрыто принудительно: ${getErrorMessage(error)}`,
            );
        }
    }

    /**
     * Проверяет, что Redis отвечает на PING.
     *
     * Перед каждым запросом ядро метод не вызывает: он нужен приложению и
     * фоновым операциям.
     *
     * @returns true, если соединение живо
     */
    public async isConnected(): Promise<boolean> {
        const client = this.#client;
        if (!client) {
            return false;
        }
        try {
            await withTimeout(
                client.ping(),
                this.#timeout('commandTimeout', DEFAULT_COMMAND_TIMEOUT),
                'проверка PING',
            );
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Готовит индексы таблиц.
     *
     * Redis не требует DDL: строки и индексы появляются при записи. Метод
     * запоминает объявленные индексы и TTL, а если объявление индекса
     * изменилось — пересобирает множество из уже записанных строк. Вызов с
     * подмножеством таблиц схемы остальных не сбрасывает.
     *
     * @param tables Описания таблиц: встроенные и `appConfig.dbTables`
     * @returns true, если индексы готовы; false — ошибка Redis (записана в лог)
     */
    public async ensureSchema(tables: readonly IDbTableSchema[]): Promise<boolean> {
        if (!tables.length) {
            return true;
        }
        const client = this.#client;
        if (!client) {
            this._saveLog('ensureSchema: нет подключения к базе данных');
            return false;
        }
        try {
            for (const table of tables) {
                await this.#prepareTable(client, table);
                if (this.#meta(table.tableName).ttl) {
                    try {
                        await this.#cleanExpired(table.tableName);
                    } catch (error) {
                        // Очистка — обслуживание, а не часть подготовки схемы.
                        this._appContext.logWarn(
                            `Redis: ensureSchema: не удалось очистить истёкшие строки таблицы "${table.tableName}"`,
                            { error },
                        );
                    }
                }
            }
            return true;
        } catch (error) {
            this._saveLog('ensureSchema: не удалось подготовить индексы таблиц', error);
            return false;
        }
    }

    /**
     * Запоминает схему таблицы и при необходимости пересобирает индексы.
     * @param client Клиент Redis
     * @param table Описание таблицы
     */
    async #prepareTable(client: IRedisClient, table: IDbTableSchema): Promise<void> {
        const meta = normalizeTableSchema(table);
        this.#schemas.set(table.tableName, meta);
        const keys = this.#keys(table.tableName);
        const stored = await this.#readStoredPrefixes(client, keys.schema);
        const current = meta.prefixes.map((prefix) => JSON.stringify(prefix));
        const storedSet = new Set((stored ?? []).map((prefix) => JSON.stringify(prefix)));
        const missing = current.filter((prefix) => !storedSet.has(prefix));
        if (missing.length) {
            // Нет описания, но строки уже есть: индексы писал адаптер без схемы.
            const backfill = stored === null ? meta.prefixes : this.#prefixesFrom(missing);
            if (backfill.length && (await client.exists(keys.rows)) === 1) {
                await this.#backfill(keys, backfill);
            }
        }
        if (!stored || missing.length || stored.length !== current.length) {
            await client.set(keys.schema, JSON.stringify({ prefixes: meta.prefixes }));
        }
    }

    /**
     * Превращает JSON-префиксы обратно в наборы полей.
     * @param values Строки JSON
     */
    #prefixesFrom(values: readonly string[]): string[][] {
        return values.map((value) => JSON.parse(value) as string[]);
    }

    /**
     * Читает сохранённое описание индексов.
     * @param client Клиент Redis
     * @param key Ключ описания
     * @returns Префиксы или null, если описания нет или оно повреждено
     */
    async #readStoredPrefixes(client: IRedisClient, key: string): Promise<string[][] | null> {
        const raw = await client.get(key);
        if (raw === null) {
            return null;
        }
        try {
            const parsed: unknown = JSON.parse(raw);
            if (typeof parsed !== 'object' || parsed === null) {
                throw new Error('описание не объект');
            }
            const prefixes = (parsed as { prefixes?: unknown }).prefixes;
            if (
                !Array.isArray(prefixes) ||
                !prefixes.every(
                    (prefix) =>
                        Array.isArray(prefix) && prefix.every((field) => typeof field === 'string'),
                )
            ) {
                throw new Error('некорректный список префиксов');
            }
            return prefixes as string[][];
        } catch (error) {
            this._appContext.logWarn(
                `Redis: описание индексов таблицы повреждено, индексы будут пересобраны: ${getErrorMessage(error)}`,
            );
            return null;
        }
    }

    /**
     * Пересобирает индексы по уже записанным строкам.
     * @param keys Имена ключей таблицы
     * @param prefixes Префиксы, которых не было в описании
     */
    async #backfill(keys: ITableKeys, prefixes: readonly (readonly string[])[]): Promise<void> {
        const client = this.#requireClient();
        let batch: string[] = [];
        for await (const rowKey of this.#scanSet(keys.rows, false)) {
            batch.push(rowKey);
            if (batch.length >= READ_BATCH) {
                await this.#backfillBatch(client, batch, prefixes, keys);
                batch = [];
            }
        }
        if (batch.length) {
            await this.#backfillBatch(client, batch, prefixes, keys);
        }
    }

    /**
     * Добавляет пачку строк в индексы.
     * @param client Клиент Redis
     * @param rowKeys Ключи строк
     * @param prefixes Префиксы индексов
     * @param keys Имена ключей таблицы
     */
    async #backfillBatch(
        client: IRedisClient,
        rowKeys: readonly string[],
        prefixes: readonly (readonly string[])[],
        keys: ITableKeys,
    ): Promise<void> {
        const read = client.multi();
        for (const rowKey of rowKeys) {
            read.hgetall(rowKey);
        }
        const results = await this.#execTransaction(read);
        if (!results) {
            throw new Error('Redis: чтение строк для пересборки индексов отменено.');
        }
        const write = client.multi();
        let commands = 0;
        for (let index = 0; index < rowKeys.length; index++) {
            const rowKey = rowKeys[index];
            const value = this.#resultValue(results[index]);
            if (rowKey === undefined) {
                continue;
            }
            if (!this.#isHash(value)) {
                // Строка исчезла между чтением и пересборкой — индекс не нужен.
                continue;
            }
            if (Object.keys(value).length === 0) {
                // HGETALL несуществующего ключа вернул пустой хеш: строка истекла.
                continue;
            }
            const row = this.#decodeHash(value);
            if (!row) {
                continue;
            }
            const indexKeys = collectIndexKeys(prefixes, row);
            for (const hash of indexKeys) {
                write.sadd(keys.index(hash), rowKey);
                commands++;
            }
        }
        if (commands) {
            await this.#execTransaction(write);
        }
    }

    /**
     * Возвращает значение из результата `EXEC`.
     * @param entry Элемент результата
     */
    #resultValue(entry: unknown): unknown {
        return Array.isArray(entry) ? entry[1] : undefined;
    }

    /**
     * Проверяет, что значение похоже на хеш Redis.
     * @param value Значение результата
     */
    #isHash(value: unknown): value is Record<string, string> {
        return (
            typeof value === 'object' &&
            value !== null &&
            !Array.isArray(value) &&
            Object.values(value).every((item) => typeof item === 'string')
        );
    }

    /**
     * Разбирает хеш строки.
     * @param raw Поля и JSON-значения
     * @returns Строка или null, если она пуста или повреждена
     */
    #decodeHash(raw: Record<string, string>): Record<string, unknown> | null {
        const fields = Object.keys(raw);
        if (!fields.length) {
            return null;
        }
        const row: Record<string, unknown> = {};
        for (const field of fields) {
            if (isReservedField(field)) {
                // Данные в Redis мог изменить кто-то в обход адаптера: ключ
                // прототипа в хеше не должен попасть в объект строки.
                throw new Error(`Строка содержит зарезервированное поле "${field}".`);
            }
            const value = raw[field];
            if (typeof value !== 'string') {
                throw new Error(`Поле "${field}" прочитано не строкой.`);
            }
            try {
                row[field] = JSON.parse(value) as unknown;
            } catch {
                // Ошибку не глотаем: «не найдено» ядро приняло бы за нового
                // пользователя и перезаписало повреждённую запись.
                throw new Error(`Повреждённое значение поля "${field}".`);
            }
        }
        return row;
    }

    /**
     * Пошагово читает множество без повторов.
     *
     * `SSCAN` может вернуть один элемент дважды (перестройка хеш-таблицы), а
     * список строк с дублями — неверный результат выборки. Множество ключей
     * ограничено размером таблицы: полный перебор и так читает её целиком.
     *
     * @param setKey Ключ множества
     * @param dedupe Убирать повторы; для пересборки индексов не нужно
     */
    async *#scanSet(setKey: string, dedupe = true): AsyncGenerator<string> {
        const client = this.#requireClient();
        const seen = dedupe ? new Set<string>() : null;
        let cursor = '0';
        do {
            const [next, batch] = await client.sscan(setKey, cursor, 'COUNT', SCAN_COUNT);
            cursor = next;
            for (const member of batch) {
                if (!seen || !seen.has(member)) {
                    seen?.add(member);
                    yield member;
                }
            }
        } while (cursor !== '0');
    }

    /**
     * Собирает ключи до изменения множеств.
     *
     * `_update` и `_remove` меняют индексы и множество строк. Делать это во
     * время `SSCAN` нельзя: удалённый участник может сдвинуть курсор, и часть
     * строк останется необработанной.
     *
     * @param keys Итератор ключей
     */
    async #collectKeys(keys: AsyncIterable<string>): Promise<string[]> {
        const result: string[] = [];
        for await (const key of keys) {
            result.push(key);
        }
        return result;
    }

    /**
     * Читает строки по ключам пачками.
     * @param keys Ключи строк
     * @param sourceSet Множество, из которого взяты ключи: висячие участники
     *   (строка удалена или истекла по TTL) из него убираются
     * @param tableName Имя таблицы: висячий ключ убирается и из множества строк
     */
    async *#readRows(
        keys: AsyncIterable<string>,
        sourceSet: string | null,
        tableName: string,
    ): AsyncGenerator<Record<string, unknown>> {
        const client = this.#requireClient();
        const stale: string[] = [];
        let batch: string[] = [];
        for await (const key of keys) {
            batch.push(key);
            if (batch.length >= READ_BATCH) {
                for await (const row of this.#readBatch(client, batch, stale)) {
                    yield row;
                }
                batch = [];
            }
        }
        if (batch.length) {
            for await (const row of this.#readBatch(client, batch, stale)) {
                yield row;
            }
        }
        await this.#cleanupStale(client, tableName, sourceSet, stale);
    }

    /**
     * Убирает из множеств ключи исчезнувших строк.
     *
     * Очистка выполняется после полного прохода: менять множество во время
     * `SSCAN` нельзя, иначе часть строк будет пропущена.
     *
     * @param client Клиент Redis
     * @param tableName Имя таблицы
     * @param sourceSet Множество-источник ключей
     * @param stale Ключи, которых уже нет в Redis
     */
    async #cleanupStale(
        client: IRedisClient,
        tableName: string,
        sourceSet: string | null,
        stale: readonly string[],
    ): Promise<void> {
        if (!stale.length) {
            return;
        }
        const keys = this.#keys(tableName);
        const meta = this.#meta(tableName);
        // Чистим пачками: один MULTI на миллион висячих ключей занял бы
        // память всего процесса и заблокировал соединение.
        for (let start = 0; start < stale.length; start += READ_BATCH) {
            const cleanup = client.multi();
            for (const rowKey of stale.slice(start, start + READ_BATCH)) {
                cleanup.srem(keys.rows, rowKey);
                if (meta.ttl) {
                    cleanup.zrem(keys.expires, rowKey);
                }
                if (sourceSet && sourceSet !== keys.rows) {
                    cleanup.srem(sourceSet, rowKey);
                }
            }
            try {
                await this.#execTransaction(cleanup);
            } catch (error) {
                // Очистка — обслуживание: найденные строки уже отданы вызывающему.
                this._saveLog('Не удалось убрать висячие ключи из множества.', error);
            }
        }
    }

    /**
     * Читает пачку строк одним MULTI.
     * @param client Клиент Redis
     * @param rowKeys Ключи строк
     * @param stale Сюда добавляются ключи строк, которых нет в Redis
     */
    async *#readBatch(
        client: IRedisClient,
        rowKeys: readonly string[],
        stale: string[],
    ): AsyncGenerator<Record<string, unknown>> {
        const read = client.multi();
        for (const rowKey of rowKeys) {
            read.hgetall(rowKey);
        }
        const results = await this.#execTransaction(read);
        if (!results) {
            throw new Error('Redis: чтение строк отменено.');
        }
        for (let index = 0; index < rowKeys.length; index++) {
            const rowKey = rowKeys[index];
            if (rowKey === undefined) {
                continue;
            }
            const value = this.#resultValue(results[index]);
            const row = this.#isHash(value) ? this.#decodeHash(value) : null;
            if (!row) {
                stale.push(rowKey);
                continue;
            }
            yield row;
        }
    }

    /**
     * Разбирает ключ строки из данных записи.
     * @param query Запрос модели
     * @param data Данные записи
     * @returns Хеш ключа или null, если ключ не задан
     */
    #rowKeyFromData(query: IQuery, data: Record<string, unknown>): string | null {
        if (!query.primaryKeyName) {
            return null;
        }
        const fields = [String(query.primaryKeyName), ...(query.uniqueKeys ?? [])];
        const values: string[] = [];
        for (const field of fields) {
            const value = keyValueToString(data[field]);
            if (value === null) {
                return null;
            }
            values.push(value);
        }
        return rowKeyHash(fields, values);
    }

    /**
     * Разбирает ключ строки из условия выборки.
     *
     * Возвращает ключ, только если в условии есть все поля ключа как равенства.
     *
     * @param query Запрос модели
     * @param where Условие
     * @returns Хеш ключа или null
     */
    #rowKeyFromWhere(query: IQuery, where: Record<string, unknown>): string | null {
        if (!query.primaryKeyName) {
            return null;
        }
        const fields = [String(query.primaryKeyName), ...(query.uniqueKeys ?? [])];
        const values: string[] = [];
        for (const field of fields) {
            const value = keyValueToString(where[field]);
            if (value === null) {
                return null;
            }
            values.push(value);
        }
        return rowKeyHash(fields, values);
    }

    /**
     * Определяет, откуда брать строки для выборки: ключ, вторичный индекс или
     * полный перебор таблицы.
     * @param query Запрос модели
     * @param where Условие
     * @returns Ключи строк и множество-источник (null для точного ключа)
     */
    #candidates(
        query: IQuery,
        where: Record<string, unknown> | null,
    ): { rows: AsyncIterable<string>; setKey: string | null } {
        const keys = this.#keys(query.tableName);
        const exact = where ? this.#rowKeyFromWhere(query, where) : null;
        if (exact) {
            return { rows: singleKey(keys.row(exact)), setKey: null };
        }
        const index = findIndexPrefix(this.#meta(query.tableName).prefixes, where);
        if (index) {
            const setKey = keys.index(indexKeyHash(index.fields, index.values));
            return { rows: this.#scanSet(setKey), setKey };
        }
        return { rows: this.#scanSet(keys.rows), setKey: keys.rows };
    }

    /**
     * Выполняет SELECT.
     *
     * @param selectData Информация о таблице
     * @param where Условие выборки
     * @param isOne Вернуть одну запись вместо массива
     * @returns `{ status: true, data }` при найденных строках, `{ status: false }`
     *   при пустой выборке, `{ status: false, error }` при сбое
     */
    public async _select(
        selectData: IQuery,
        where: IQueryData | null,
        isOne: boolean,
    ): Promise<IModelRes> {
        const client = this.#client;
        if (!client) {
            return { status: false, error: 'Нет подключения к базе данных' };
        }
        try {
            const condition = (where ?? null) as Record<string, unknown> | null;
            validateWhere(condition);
            const candidates = this.#candidates(selectData, condition);
            const rows = this.#readRows(candidates.rows, candidates.setKey, selectData.tableName);
            if (isOne) {
                for await (const row of rows) {
                    if (matchesRow(row, condition)) {
                        return { status: true, data: row };
                    }
                }
                return { status: false };
            }
            const result: Record<string, unknown>[] = [];
            for await (const row of rows) {
                if (matchesRow(row, condition)) {
                    result.push(row);
                }
            }
            if (!result.length) {
                return { status: false };
            }
            return { status: true, data: result };
        } catch (error) {
            if (error instanceof QueryValidationError) {
                return { status: false, error: error.message };
            }
            this._saveLog(`Ошибка SELECT из таблицы "${selectData.tableName}"`, error);
            return { status: false, error: getErrorMessage(error) };
        }
    }

    /**
     * Приводит данные к правилам модели и проверяет, что они записываются.
     *
     * Ключевые поля не обрезаются: по обрезанному ключу модель уже не найдёт
     * строку, поэтому запись с слишком длинным ключом отклоняется.
     *
     * @param query Запрос с правилами
     * @param data Данные записи
     * @returns Подготовленные данные или null при ошибке
     */
    #sanitize(query: IQuery, data: IQueryData | null): IQueryData | null {
        if (!data) {
            return null;
        }
        const keyFields = this.#keyFieldSet(query);
        const rules = this.#ruleMap(query);
        const result: IQueryData = {};
        for (const [field, value] of Object.entries(data)) {
            if (isReservedField(field)) {
                this._saveLog(`Поле "${field}" зарезервировано и не может быть записано.`);
                return null;
            }
            if (value === undefined) {
                continue;
            }
            const prepared = this.#prepareField(
                field,
                value,
                keyFields.has(field),
                rules.get(field),
            );
            if (!prepared.ok) {
                this._saveLog(`Поле "${field}" ${prepared.reason}.`);
                return null;
            }
            result[field] = prepared.value;
        }
        const oversized = this.#findOversizedKey(query, keyFields, result);
        if (oversized) {
            this._saveLog(
                `Ключевое поле "${oversized.field}" длиннее ${oversized.max} символов — запись отклонена.`,
            );
            return null;
        }
        return result;
    }

    /**
     * Набор полей составного ключа таблицы.
     * @param query Запрос модели
     */
    #keyFieldSet(query: IQuery): Set<string> {
        return new Set(
            [String(query.primaryKeyName ?? ''), ...(query.uniqueKeys ?? [])].filter(
                (field) => field !== '',
            ),
        );
    }

    /**
     * Правила модели, разложенные по полям.
     * @param query Запрос модели
     */
    #ruleMap(query: IQuery): Map<string, { type: string; max?: number }> {
        const rules = new Map<string, { type: string; max?: number }>();
        for (const rule of query.rules ?? []) {
            for (const name of rule.name) {
                const entry: { type: string; max?: number } = { type: rule.type };
                if (rule.max !== undefined) {
                    entry.max = rule.max;
                }
                rules.set(name, entry);
            }
        }
        return rules;
    }

    /**
     * Приводит одно значение к правилу модели.
     *
     * Ключевые поля не обрезаются и не приводятся: по изменённому ключу модель
     * уже не найдёт строку. Слишком длинный ключ отклоняет запись.
     *
     * @param field Имя поля
     * @param value Значение
     * @param isKey Поле входит в ключ таблицы
     * @param rule Правило модели для поля
     */
    #prepareField(
        field: string,
        value: unknown,
        isKey: boolean,
        rule?: { type: string; max?: number },
    ): TPreparedField {
        if (!isKey && rule) {
            if (
                (rule.type === 'string' || rule.type === 'text') &&
                typeof value === 'string' &&
                rule.max !== undefined
            ) {
                return { ok: true, value: Text.resize(value, rule.max) };
            }
            if (
                (rule.type === 'int' || rule.type === 'integer' || rule.type === 'bool') &&
                value !== null
            ) {
                const number = typeof value === 'number' ? value : Number(value);
                return Number.isFinite(number)
                    ? { ok: true, value: number }
                    : { ok: false, reason: 'не приводится к числу' };
            }
        }
        return isEncodable(value)
            ? { ok: true, value }
            : { ok: false, reason: 'не сериализуется в JSON' };
    }

    /**
     * Ищет ключевое поле длиннее лимита модели.
     * @param query Запрос с правилами
     * @param keyFields Поля ключа
     * @param data Подготовленные данные
     */
    #findOversizedKey(
        query: IQuery,
        keyFields: ReadonlySet<string>,
        data: Record<string, unknown>,
    ): { field: string; max: number } | null {
        for (const rule of query.rules ?? []) {
            if (rule.max === undefined || (rule.type !== 'string' && rule.type !== 'text')) {
                continue;
            }
            for (const field of rule.name) {
                if (!keyFields.has(field)) {
                    continue;
                }
                const value = data[field];
                if (typeof value === 'string' && value.length > rule.max) {
                    return { field, max: rule.max };
                }
            }
        }
        return null;
    }

    /**
     * Собирает изменения для UPDATE: ключевые поля не меняются, `undefined`
     * пропускается.
     * @param query Запрос с условием
     * @param data Подготовленные данные
     * @returns Изменения или null, если меняется ключ
     */
    #prepareChanges(
        query: IQuery,
        data: IQueryData,
        condition: Record<string, unknown>,
    ): IQueryData | null {
        const keyFields = this.#keyFieldSet(query);
        const result: IQueryData = {};
        for (const [field, value] of Object.entries(data)) {
            if (!keyFields.has(field)) {
                result[field] = value;
                continue;
            }
            // Строка адресуется ключом: пустой или null ключ в данных не сходится
            // с сохранённой записью, поэтому честно сообщаем об ошибке.
            if (keyValueToString(value) === null) {
                this._saveLog(`Ключевое поле "${field}" не задано — обновление отклонено.`);
                return null;
            }
            const current = condition[field];
            if (current === undefined || !scalarEquals(value, current)) {
                this._saveLog(
                    `Изменение ключевого поля "${field}" не поддерживается: удалите строку и создайте новую.`,
                );
                return null;
            }
        }
        return result;
    }

    /**
     * Добавляет запись.
     *
     * Строка занимает ключ атомарно: `WATCH` не даёт двум запросам вставить
     * одну и ту же запись, а занятый ключ возвращает `false` без перезаписи.
     *
     * @param insertData Запрос с данными
     * @returns true при успешной вставке, false — ключ занят или ошибка Redis
     */
    public async _insert(insertData: IQuery): Promise<boolean> {
        const client = this.#client;
        if (!client) {
            return false;
        }
        await this.#cleanExpiredSafe(insertData.tableName);
        const data = this.#sanitize(insertData, insertData.data);
        if (!data) {
            return false;
        }
        const hash = this.#rowKeyFromData(insertData, data);
        if (!hash) {
            this._saveLog('Не задан ключ записи: проверьте поля userId/primaryKeyName в данных.');
            return false;
        }
        const keys = this.#keys(insertData.tableName);
        const rowKey = keys.row(hash);
        const indexes = this.#indexKeys(insertData.tableName, data);
        try {
            const row = data as Record<string, unknown>;
            for (let attempt = 0; attempt < WATCH_RETRIES; attempt++) {
                await client.watch(rowKey);
                try {
                    if ((await client.exists(rowKey)) !== 0) {
                        await this.#unwatch(client);
                        return false;
                    }
                    const multi = client.multi();
                    for (const [field, value] of Object.entries(data)) {
                        multi.hset(rowKey, field, encodeValue(value));
                    }
                    multi.sadd(keys.rows, rowKey);
                    for (const indexKey of indexes) {
                        multi.sadd(indexKey, rowKey);
                    }
                    this.#applyInsertTtl(multi, rowKey, insertData.tableName, row);
                    const results = await this.#execTransaction(multi);
                    if (results === null) {
                        continue;
                    }
                    return true;
                } catch (error) {
                    await this.#unwatch(client);
                    throw error;
                }
            }
            this._saveLog('Вставка отменена: ключ занят конкурирующей записью.');
            return false;
        } catch (error) {
            this._saveLog(`Ошибка записи в таблицу "${insertData.tableName}"`, error);
            return false;
        }
    }

    /**
     * Обновляет строки, совпавшие с полным условием.
     *
     * Ключевые поля строки не меняются: для смены ключа нужна новая строка.
     * Поле со значением `undefined` в изменения не попадает.
     *
     * @param updateData Запрос: условие в `query`, новые значения в `data`
     * @returns true, если команда выполнена (в том числе без совпавших строк),
     *   false при ошибке или попытке сменить ключ
     */
    public async _update(updateData: IQuery): Promise<boolean> {
        const client = this.#client;
        if (!client) {
            return false;
        }
        const condition = updateData.query as Record<string, unknown> | null;
        if (!condition || !Object.keys(condition).length) {
            this._saveLog('UPDATE без условия не выполняется.');
            return false;
        }
        const data = this.#sanitize(updateData, updateData.data);
        if (!data) {
            return false;
        }
        try {
            // Условие проверяем до изменений: даже пустой UPDATE не должен
            // принимать неизвестный оператор за «нет совпавших строк».
            validateWhere(condition);
            await this.#cleanExpiredSafe(updateData.tableName);
            const changes = this.#prepareChanges(updateData, data, condition);
            if (!changes) {
                return false;
            }
            if (!Object.keys(changes).length) {
                return true;
            }
            const candidates = this.#candidates(updateData, condition);
            const rowKeys = await this.#collectKeys(candidates.rows);
            for (const rowKey of rowKeys) {
                await this.#updateRow(
                    updateData.tableName,
                    rowKey,
                    condition,
                    changes,
                    candidates.setKey,
                );
            }
            return true;
        } catch (error) {
            if (error instanceof QueryValidationError) {
                this._saveLog(`UPDATE отклонён: ${error.message}`);
                return false;
            }
            this._saveLog(`Ошибка UPDATE таблицы "${updateData.tableName}"`, error);
            return false;
        }
    }

    /**
     * Обновляет одну строку под `WATCH`.
     * @param tableName Имя таблицы
     * @param rowKey Ключ строки
     * @param condition Условие выборки
     * @param changes Изменяемые поля
     * @param sourceSet Множество-источник ключа
     */
    async #updateRow(
        tableName: string,
        rowKey: string,
        condition: Record<string, unknown>,
        changes: IQueryData,
        sourceSet: string | null,
    ): Promise<void> {
        const client = this.#requireClient();
        for (let attempt = 0; attempt < WATCH_RETRIES; attempt++) {
            await client.watch(rowKey);
            try {
                const row = await this.#readRow(client, rowKey);
                if (!row) {
                    await this.#unwatch(client);
                    await this.#dropRowMember(client, tableName, sourceSet, rowKey);
                    return;
                }
                if (!matchesRow(row, condition)) {
                    await this.#unwatch(client);
                    return;
                }
                const merged = { ...row, ...changes };
                const oldIndexes = new Set(this.#indexKeys(tableName, row));
                const newIndexes = new Set(this.#indexKeys(tableName, merged));
                const multi = client.multi();
                for (const [field, value] of Object.entries(changes)) {
                    multi.hset(rowKey, field, encodeValue(value));
                }
                for (const key of oldIndexes) {
                    if (!newIndexes.has(key)) {
                        multi.srem(key, rowKey);
                    }
                }
                for (const key of newIndexes) {
                    if (!oldIndexes.has(key)) {
                        multi.sadd(key, rowKey);
                    }
                }
                if (
                    sourceSet &&
                    sourceSet !== this.#keys(tableName).rows &&
                    !oldIndexes.has(sourceSet)
                ) {
                    // Участник индекса остался от прежних данных: строка уже
                    // не совпадает с индексом, убираем её из множества.
                    multi.srem(sourceSet, rowKey);
                }
                this.#applyUpdateTtl(multi, rowKey, tableName, merged);
                const results = await this.#execTransaction(multi);
                if (results === null) {
                    continue;
                }
                return;
            } catch (error) {
                await this.#unwatch(client);
                throw error;
            }
        }
        throw new Error('Redis: не удалось обновить строку из-за конкурентных изменений.');
    }

    /**
     * Удаляет строки, совпавшие с полным условием.
     * @param removeData Запрос с условием
     * @returns true, если команда выполнена (в том числе без совпавших строк),
     *   false при ошибке или пустом условии
     */
    public async _remove(removeData: IQuery): Promise<boolean> {
        const client = this.#client;
        if (!client) {
            return false;
        }
        const condition = removeData.query as Record<string, unknown> | null;
        if (!condition || !Object.keys(condition).length) {
            this._saveLog('DELETE без условия не выполняется.');
            return false;
        }
        try {
            validateWhere(condition);
            const candidates = this.#candidates(removeData, condition);
            const rowKeys = await this.#collectKeys(candidates.rows);
            for (const rowKey of rowKeys) {
                await this.#removeRow(removeData.tableName, rowKey, condition, candidates.setKey);
            }
            return true;
        } catch (error) {
            if (error instanceof QueryValidationError) {
                this._saveLog(`DELETE отклонён: ${error.message}`);
                return false;
            }
            this._saveLog(`Ошибка DELETE из таблицы "${removeData.tableName}"`, error);
            return false;
        }
    }

    /**
     * Удаляет одну строку под `WATCH`.
     * @param tableName Имя таблицы
     * @param rowKey Ключ строки
     * @param condition Условие выборки
     * @param sourceSet Множество-источник ключа
     */
    async #removeRow(
        tableName: string,
        rowKey: string,
        condition: Record<string, unknown>,
        sourceSet: string | null,
    ): Promise<void> {
        const client = this.#requireClient();
        const tableKeys = this.#keys(tableName);
        for (let attempt = 0; attempt < WATCH_RETRIES; attempt++) {
            await client.watch(rowKey);
            try {
                const row = await this.#readRow(client, rowKey);
                if (!row) {
                    await this.#unwatch(client);
                    await this.#dropRowMember(client, tableName, sourceSet, rowKey);
                    return;
                }
                if (!matchesRow(row, condition)) {
                    await this.#unwatch(client);
                    return;
                }
                const multi = client.multi();
                multi.del(rowKey);
                multi.srem(tableKeys.rows, rowKey);
                if (this.#meta(tableName).ttl) {
                    multi.zrem(tableKeys.expires, rowKey);
                }
                for (const indexKey of this.#indexKeys(tableName, row)) {
                    multi.srem(indexKey, rowKey);
                }
                if (sourceSet && sourceSet !== tableKeys.rows) {
                    multi.srem(sourceSet, rowKey);
                }
                const results = await this.#execTransaction(multi);
                if (results === null) {
                    continue;
                }
                return;
            } catch (error) {
                await this.#unwatch(client);
                throw error;
            }
        }
        throw new Error('Redis: не удалось удалить строку из-за конкурентных изменений.');
    }

    /**
     * Читает одну строку.
     * @param client Клиент Redis
     * @param rowKey Ключ строки
     */
    async #readRow(client: IRedisClient, rowKey: string): Promise<Record<string, unknown> | null> {
        const raw = await client.hgetall(rowKey);
        return this.#decodeHash(raw);
    }

    /**
     * Ставит TTL новой строке.
     * @param multi Транзакция
     * @param rowKey Ключ строки
     * @param tableName Имя таблицы
     * @param row Данные записи
     */
    #applyInsertTtl(
        multi: IRedisTransaction,
        rowKey: string,
        tableName: string,
        row: Record<string, unknown>,
    ): void {
        const ttl = this.#meta(tableName).ttl;
        if (!ttl) {
            return;
        }
        const expireAt = ttlExpireAt(ttl, row);
        if (expireAt !== null) {
            multi.pexpireat(rowKey, expireAt);
            // Отдельный индекс сроков: Redis удаляет хеш сам, но участник
            // множества строк остался бы навсегда. По ZSET его можно найти.
            multi.zadd(this.#keys(tableName).expires, expireAt, rowKey);
        }
    }

    /**
     * Обновляет TTL строки: новое значение поля или снятие старого срока.
     * @param multi Транзакция
     * @param rowKey Ключ строки
     * @param tableName Имя таблицы
     * @param row Строка после изменений
     */
    #applyUpdateTtl(
        multi: IRedisTransaction,
        rowKey: string,
        tableName: string,
        row: Record<string, unknown>,
    ): void {
        const ttl = this.#meta(tableName).ttl;
        if (!ttl) {
            return;
        }
        const expires = this.#keys(tableName).expires;
        const expireAt = ttlExpireAt(ttl, row);
        if (expireAt === null) {
            multi.persist(rowKey);
            multi.zrem(expires, rowKey);
        } else {
            multi.pexpireat(rowKey, expireAt);
            multi.zadd(expires, expireAt, rowKey);
        }
    }

    /**
     * Запускает очистку истёкших строк, не отменяя запись при её сбое.
     *
     * Очистка вызывается на каждой записи в TTL-таблицу: приток истечений
     * совпадает с притоком новых строк, поэтому одна очистка на запись не
     * даёт множеству строк расти. Если истёкших строк нет, это один
     * `ZRANGEBYSCORE`.
     *
     * @param tableName Имя таблицы
     */
    async #cleanExpiredSafe(tableName: string): Promise<void> {
        if (!this.#meta(tableName).ttl) {
            return;
        }
        try {
            await this.#cleanExpired(tableName);
        } catch (error) {
            this._saveLog(`Не удалось очистить истёкшие строки таблицы "${tableName}"`, error);
        }
    }

    /**
     * Убирает из множеств строки, срок которых истёк.
     *
     * Redis уже удалил хеши, поэтому индексы таких строк восстановить нельзя —
     * они очищаются при чтении через индекс. Множество строк и индекс сроков
     * очищаются здесь. Проверка хешей и удаление идут под `WATCH`: если строку
     * успели продлить, `EXEC` отменится и живая запись не пострадает.
     *
     * @param tableName Имя таблицы
     */
    async #cleanExpired(tableName: string): Promise<void> {
        const client = this.#requireClient();
        const keys = this.#keys(tableName);
        const members = await client.zrangebyscore(
            keys.expires,
            '-inf',
            Date.now(),
            'LIMIT',
            0,
            EXPIRED_CLEANUP_BATCH,
        );
        if (!members.length) {
            return;
        }
        for (let attempt = 0; attempt < WATCH_RETRIES; attempt++) {
            await client.watch(...members);
            try {
                const states = await Promise.all(members.map((rowKey) => client.exists(rowKey)));
                const missing = members.filter((_rowKey, index) => states[index] === 0);
                if (!missing.length) {
                    await this.#unwatch(client);
                    return;
                }
                const multi = client.multi();
                for (const rowKey of missing) {
                    multi.srem(keys.rows, rowKey);
                    multi.zrem(keys.expires, rowKey);
                }
                const results = await this.#execTransaction(multi);
                if (results === null) {
                    continue;
                }
                return;
            } catch (error) {
                await this.#unwatch(client);
                throw error;
            }
        }
        throw new Error('Redis: не удалось убрать истёкшие строки из-за конкурентных изменений.');
    }

    /**
     * Снимает `WATCH` при выходе без `EXEC`.
     * @param client Клиент Redis
     */
    async #unwatch(client: IRedisClient): Promise<void> {
        try {
            await client.unwatch();
        } catch (error) {
            this._saveLog('Не удалось снять WATCH с ключа.', error);
        }
    }

    /**
     * Убирает ключ строки из множества строк и из множества-источника.
     *
     * Строка могла истечь по TTL: Redis удаляет её хеш, а участники множеств
     * остаются. Без очистки перебор таблицы растёт с каждой истёкшей строкой.
     *
     * @param client Клиент Redis
     * @param tableName Имя таблицы
     * @param setKey Множество, из которого взят ключ (может совпадать с rows)
     * @param rowKey Ключ строки
     */
    async #dropRowMember(
        client: IRedisClient,
        tableName: string,
        setKey: string | null,
        rowKey: string,
    ): Promise<void> {
        const rows = this.#keys(tableName).rows;
        try {
            await client.srem(rows, rowKey);
            if (this.#meta(tableName).ttl) {
                await client.zrem(this.#keys(tableName).expires, rowKey);
            }
            if (setKey && setKey !== rows) {
                await client.srem(setKey, rowKey);
            }
        } catch (error) {
            this._saveLog('Не удалось убрать висячий ключ из множества.', error);
        }
    }

    /**
     * Выполняет транзакцию и проверяет ошибки отдельных команд.
     * @param multi Транзакция
     * @returns Результаты или null, если транзакцию отменил WATCH
     */
    async #execTransaction(multi: IRedisTransaction): Promise<unknown[] | null> {
        const results = await multi.exec();
        if (results === null) {
            return null;
        }
        for (const entry of results) {
            if (Array.isArray(entry) && entry[0]) {
                throw entry[0] instanceof Error ? entry[0] : new Error(String(entry[0]));
            }
        }
        return results;
    }

    /**
     * Выполняет произвольную команду через callback.
     *
     * Callback получает клиент ioredis и он же — второй аргумент: у Redis одна
     * точка входа. Возвращает `data` при `status: true` и `null` при ошибке.
     *
     * @param callback Функция с запросом
     * @returns Данные результата или null
     */
    public async _query(callback: TQueryCb<Redis, Redis>): Promise<unknown> {
        const client = this.#client;
        if (!client) {
            this._saveLog('Нет подключения к базе данных');
            return null;
        }
        try {
            // Callback получает полный клиент ioredis: scan, пайплайны и
            // Lua-скрипты доступны без ограничений адаптера.
            const driver = client as unknown as Redis;
            const result = await callback(driver, driver);
            if (result.status) {
                return result.data;
            }
            if (result.error !== undefined) {
                this._saveLog(`Ошибка запроса: ${getErrorMessage(result.error)}`);
            }
            return null;
        } catch (error) {
            this._saveLog('Ошибка в query()', error);
            return null;
        }
    }

    /**
     * Выполняет произвольную команду (см. `_query`).
     * @param callback Функция с запросом
     * @returns Данные результата или null
     */
    public query(callback: TQueryCb<Redis, Redis>): Promise<unknown> {
        return this._query(callback);
    }

    /**
     * Закрывает подключение. Повторный вызов безопасен.
     */
    public async destroy(): Promise<void> {
        // Если остановка пришла во время подключения, сначала дожидаемся его:
        // иначе #doConnect запишет клиент в уже уничтоженный адаптер.
        await this.#connectInFlight;
        await this.#closeClient();
        await super.destroy();
    }

    /**
     * Пишет ошибку в лог umbot. Значения полей и пароль сюда не попадают.
     * @param message Текст ошибки
     * @param error Исключение
     */
    protected _saveLog(message: string, error?: unknown): void {
        const text = error === undefined ? message : `${message}: ${getErrorMessage(error)}`;
        this._appContext?.logError(`Redis: ${text}`, error === undefined ? {} : { error });
    }
}
