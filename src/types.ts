import type { IDatabaseInfo } from 'umbot';
import type Redis from 'ioredis';

/**
 * Транзакция Redis: команды копятся и выполняются одним `EXEC`.
 *
 * Интерфейс повторяет подмножество `ChainableCommander` из ioredis, чтобы
 * адаптер можно было протестировать без живого сервера.
 */
export interface IRedisTransaction {
    /**
     * Записывает поле хеша.
     * @param key Ключ хеша
     * @param field Имя поля
     * @param value Значение в виде строки
     */
    hset(key: string, field: string, value: string): IRedisTransaction;
    /**
     * Читает все поля хеша.
     * @param key Ключ хеша
     */
    hgetall(key: string): IRedisTransaction;
    /**
     * Добавляет участника в множество.
     * @param key Ключ множества
     * @param member Участник
     */
    sadd(key: string, member: string): IRedisTransaction;
    /**
     * Удаляет участника из множества.
     * @param key Ключ множества
     * @param member Участник
     */
    srem(key: string, member: string): IRedisTransaction;
    /**
     * Удаляет ключ.
     * @param key Ключ
     */
    del(key: string): IRedisTransaction;
    /**
     * Добавляет участника в сортированное множество.
     * @param key Ключ множества
     * @param score Сортировочный вес
     * @param member Участник
     */
    zadd(key: string, score: number, member: string): IRedisTransaction;
    /**
     * Удаляет участника из сортированного множества.
     * @param key Ключ множества
     * @param member Участник
     */
    zrem(key: string, member: string): IRedisTransaction;
    /**
     * Ставит срок жизни ключа как момент времени.
     * @param key Ключ
     * @param timestampMs Момент удаления в миллисекундах Unix
     */
    pexpireat(key: string, timestampMs: number): IRedisTransaction;
    /**
     * Снимает срок жизни ключа.
     * @param key Ключ
     */
    persist(key: string): IRedisTransaction;
    /**
     * Выполняет накопленные команды.
     * @returns Массив результатов или `null`, если транзакцию отменил WATCH
     */
    exec(): Promise<unknown[] | null>;
}

/**
 * Минимальный интерфейс клиента Redis, который использует адаптер.
 *
 * Ему соответствуют `Redis` и `Redis.Cluster` из ioredis, поэтому существующее
 * подключение можно передать в опции `client`. В тестах этим интерфейсом
 * подменяется драйвер.
 */
export interface IRedisClient {
    /**
     * Состояние подключения ioredis (`wait`, `connecting`, `ready`, `end`).
     */
    status?: string;
    /**
     * Устанавливает подключение (нужно при `lazyConnect`).
     */
    connect(): Promise<void>;
    /**
     * Проверяет, что сервер отвечает.
     */
    ping(): Promise<string>;
    /**
     * Закрывает подключение, дожидаясь отправки накопленных команд.
     */
    quit(): Promise<unknown>;
    /**
     * Закрывает подключение немедленно.
     */
    disconnect(): void;
    /**
     * Подписывается на ошибки клиента. Без обработчика событие `error`
     * у EventEmitter завершает процесс.
     * @param event Имя события
     * @param listener Обработчик
     */
    on(event: 'error', listener: (error: Error) => void): unknown;
    /**
     * Отписывается от события клиента.
     * @param event Имя события
     * @param listener Обработчик
     */
    off?(event: 'error', listener: (error: Error) => void): unknown;
    /**
     * Читает все поля хеша.
     * @param key Ключ хеша
     */
    hgetall(key: string): Promise<Record<string, string>>;
    /**
     * Записывает поле хеша.
     * @param key Ключ хеша
     * @param field Имя поля
     * @param value Значение
     */
    hset(key: string, field: string, value: string): Promise<number>;
    /**
     * Проверяет наличие ключа.
     * @param key Ключ
     */
    exists(key: string): Promise<number>;
    /**
     * Добавляет участника в множество.
     * @param key Ключ множества
     * @param member Участник
     */
    sadd(key: string, member: string): Promise<number>;
    /**
     * Удаляет участника из множества.
     * @param key Ключ множества
     * @param member Участник
     */
    srem(key: string, member: string): Promise<number>;
    /**
     * Пошагово перебирает участников множества.
     * @param key Ключ множества
     * @param cursor Курсор предыдущего шага (`0` — первый)
     * @param countToken Литерал `COUNT`
     * @param count Сколько участников запрашивать за шаг
     */
    sscan(
        key: string,
        cursor: string | number,
        countToken: 'COUNT',
        count: string | number,
    ): Promise<[string, string[]]>;
    /**
     * Читает всех участников множества.
     * @param key Ключ множества
     */
    smembers(key: string): Promise<string[]>;
    /**
     * Читает строковое значение.
     * @param key Ключ
     */
    get(key: string): Promise<string | null>;
    /**
     * Записывает строковое значение.
     * @param key Ключ
     * @param value Значение
     */
    set(key: string, value: string): Promise<unknown>;
    /**
     * Удаляет ключи.
     * @param key Первый ключ
     * @param keys Остальные ключи
     */
    del(key: string, ...keys: string[]): Promise<number>;
    /**
     * Добавляет участника в сортированное множество.
     * @param key Ключ множества
     * @param score Сортировочный вес
     * @param member Участник
     */
    zadd(key: string, score: number, member: string): Promise<number>;
    /**
     * Удаляет участника из сортированного множества.
     * @param key Ключ множества
     * @param member Участник
     */
    zrem(key: string, member: string): Promise<number>;
    /**
     * Читает участников сортированного множества в диапазоне весов.
     * @param key Ключ множества
     * @param min Нижняя граница (`-inf` — без ограничения)
     * @param max Верхняя граница (`+inf` — без ограничения)
     * @param limitToken Литерал `LIMIT`
     * @param offset Смещение
     * @param count Сколько участников вернуть
     */
    zrangebyscore(
        key: string,
        min: string | number,
        max: string | number,
        limitToken: 'LIMIT',
        offset: number,
        count: number,
    ): Promise<string[]>;
    /**
     * Ставит срок жизни ключа как момент времени.
     * @param key Ключ
     * @param timestampMs Момент удаления в миллисекундах Unix
     */
    pexpireat(key: string, timestampMs: number): Promise<number>;
    /**
     * Снимает срок жизни ключа.
     * @param key Ключ
     */
    persist(key: string): Promise<number>;
    /**
     * Начинает слежение за ключами: `EXEC` отменится, если их изменит другой клиент.
     * @param keys Ключи
     */
    watch(...keys: string[]): Promise<unknown>;
    /**
     * Прекращает слежение.
     */
    unwatch(): Promise<unknown>;
    /**
     * Создаёт транзакцию.
     */
    multi(): IRedisTransaction;
}

/**
 * Дополнительные опции адаптера, передаются в `IAppDB.options`.
 *
 * @example
 * ```ts
 * new RedisAdapter({
 *     host: '127.0.0.1',
 *     options: { port: 6379, commandTimeout: 3000, prefix: 'my-bot' },
 * });
 * ```
 */
export interface IRedisOptions {
    /**
     * Порт сервера. По умолчанию 6379.
     */
    port?: number;
    /**
     * Полная строка подключения: `redis://`, `rediss://` или `unix://`.
     * Если задана, `host`, `user`, `pass` и `database` не используются.
     */
    connectionString?: string;
    /**
     * Готовый клиент ioredis. Адаптер не закрывает его в `destroy()`:
     * жизненным циклом такого клиента управляет приложение.
     */
    client?: IRedisClient;
    /**
     * Сколько ждать установки подключения, мс. По умолчанию 10000.
     */
    connectTimeout?: number;
    /**
     * Ограничение на одну команду, мс. По умолчанию 5000.
     * Зависшая команда не должна держать обработку запроса.
     */
    commandTimeout?: number;
    /**
     * Префикс ключей адаптера. По умолчанию `umbot`.
     * Позволяет нескольким ботам делить одну базу.
     */
    prefix?: string;
    /**
     * Настройки TLS для `rediss://`.
     */
    tls?: Record<string, unknown>;
    /**
     * Сколько раз ioredis повторяет команду при обрыве связи. По умолчанию 3.
     */
    maxRetriesPerRequest?: number;
}

/**
 * Параметры конструктора адаптера. Все поля необязательны: без них адрес
 * берётся из `appConfig.db` или из переменной окружения `REDIS_URL`.
 *
 * @example
 * ```ts
 * const config: IRedisAdapterConfig = {
 *     host: '127.0.0.1',
 *     database: '0',
 *     options: { port: 6379 },
 * };
 * ```
 */
export interface IRedisAdapterConfig {
    /** Хост сервера или строка подключения `redis://...` */
    host?: string;
    /** Имя пользователя Redis (ACL) */
    user?: string;
    /** Пароль Redis */
    pass?: string;
    /** Номер базы данных (число в строке) */
    database?: string | number;
    /** Опции адаптера */
    options?: IRedisOptions;
}

/**
 * Информация о подключении, которую адаптер хранит в `appContext.database.databaseInfo`.
 */
export interface IRedisDbInfo extends IDatabaseInfo {
    /** Клиент ioredis, через который идут команды адаптера */
    redisClient?: Redis;
}
