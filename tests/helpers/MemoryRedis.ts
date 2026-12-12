import type { IRedisClient, IRedisTransaction } from '../../src/types';

type TOp =
    | { type: 'hset'; key: string; field: string; value: string }
    | { type: 'hgetall'; key: string }
    | { type: 'sadd'; key: string; member: string }
    | { type: 'srem'; key: string; member: string }
    | { type: 'del'; key: string }
    | { type: 'zadd'; key: string; score: number; member: string }
    | { type: 'zrem'; key: string; member: string }
    | { type: 'pexpireat'; key: string; timestampMs: number }
    | { type: 'persist'; key: string };

/**
 * Транзакция in-memory Redis: команды копятся до `exec()`.
 */
class MemoryTransaction implements IRedisTransaction {
    readonly #redis: MemoryRedis;
    readonly #ops: TOp[] = [];

    constructor(redis: MemoryRedis) {
        this.#redis = redis;
    }

    hset(key: string, field: string, value: string): this {
        this.#ops.push({ type: 'hset', key, field, value });
        return this;
    }

    hgetall(key: string): this {
        this.#ops.push({ type: 'hgetall', key });
        return this;
    }

    sadd(key: string, member: string): this {
        this.#ops.push({ type: 'sadd', key, member });
        return this;
    }

    srem(key: string, member: string): this {
        this.#ops.push({ type: 'srem', key, member });
        return this;
    }

    del(key: string): this {
        this.#ops.push({ type: 'del', key });
        return this;
    }

    zadd(key: string, score: number, member: string): this {
        this.#ops.push({ type: 'zadd', key, score, member });
        return this;
    }

    zrem(key: string, member: string): this {
        this.#ops.push({ type: 'zrem', key, member });
        return this;
    }

    pexpireat(key: string, timestampMs: number): this {
        this.#ops.push({ type: 'pexpireat', key, timestampMs });
        return this;
    }

    persist(key: string): this {
        this.#ops.push({ type: 'persist', key });
        return this;
    }

    exec(): Promise<unknown[] | null> {
        return this.#redis.execTransaction(this.#ops);
    }
}

/**
 * In-memory подмножество Redis для тестов адаптера.
 *
 * Повторяет только команды, которые использует адаптер, включая семантику
 * `WATCH`/`MULTI` (конфликт даёт `exec() === null`) и истечение ключей по
 * `PEXPIREAT`. Данные между `quit()`/`connect()` сохраняются, как у сервера.
 */
export class MemoryRedis implements IRedisClient {
    status = 'wait';

    readonly hashes = new Map<string, Map<string, string>>();
    readonly sets = new Map<string, Set<string>>();
    readonly zsets = new Map<string, Map<string, number>>();
    readonly strings = new Map<string, string>();
    readonly expiries = new Map<string, number>();
    /** Имена выполненных команд — для проверки выбранного пути (индекс или перебор). */
    readonly commands: string[] = [];

    readonly #versions = new Map<string, number>();
    readonly #watched = new Map<string, number>();
    #errorListener: ((error: Error) => void) | null = null;
    #connectCalls = 0;
    #quitCalls = 0;
    #failNextExec = false;

    async connect(): Promise<void> {
        this.#connectCalls++;
        this.status = 'ready';
    }

    async ping(): Promise<string> {
        if (this.status !== 'ready') {
            throw new Error('Redis is not connected');
        }
        this.commands.push('ping');
        return 'PONG';
    }

    async quit(): Promise<unknown> {
        this.#quitCalls++;
        this.status = 'end';
        return 'OK';
    }

    disconnect(): void {
        this.status = 'end';
    }

    on(event: 'error', listener: (error: Error) => void): unknown {
        if (event === 'error') {
            this.#errorListener = listener;
        }
        return this;
    }

    off(event: 'error', listener: (error: Error) => void): unknown {
        if (event === 'error' && this.#errorListener === listener) {
            this.#errorListener = null;
        }
        return this;
    }

    async hgetall(key: string): Promise<Record<string, string>> {
        this.commands.push('hgetall');
        if (!this.#alive(key)) {
            return {};
        }
        const hash = this.hashes.get(key);
        return hash ? Object.fromEntries(hash) : {};
    }

    async hset(key: string, field: string, value: string): Promise<number> {
        this.commands.push('hset');
        this.#alive(key);
        let hash = this.hashes.get(key);
        if (!hash) {
            hash = new Map();
            this.hashes.set(key, hash);
        }
        const created = hash.has(field) ? 0 : 1;
        hash.set(field, value);
        this.#bump(key);
        return created;
    }

    async exists(key: string): Promise<number> {
        this.commands.push('exists');
        if (!this.#alive(key)) {
            return 0;
        }
        const exists = this.hashes.has(key) || this.sets.has(key) || this.strings.has(key) ? 1 : 0;
        return exists;
    }

    async sadd(key: string, member: string): Promise<number> {
        this.commands.push('sadd');
        this.#alive(key);
        let set = this.sets.get(key);
        if (!set) {
            set = new Set();
            this.sets.set(key, set);
        }
        if (set.has(member)) {
            return 0;
        }
        set.add(member);
        this.#bump(key);
        return 1;
    }

    async srem(key: string, member: string): Promise<number> {
        this.commands.push('srem');
        if (!this.#alive(key)) {
            return 0;
        }
        const set = this.sets.get(key);
        if (!set || !set.delete(member)) {
            return 0;
        }
        this.#bump(key);
        return 1;
    }

    async sscan(
        key: string,
        _cursor: string | number,
        _countToken: 'COUNT',
        _count: string | number,
    ): Promise<[string, string[]]> {
        this.commands.push('sscan');
        if (!this.#alive(key)) {
            return ['0', []];
        }
        return ['0', [...(this.sets.get(key) ?? [])]];
    }

    async smembers(key: string): Promise<string[]> {
        this.commands.push('smembers');
        if (!this.#alive(key)) {
            return [];
        }
        return [...(this.sets.get(key) ?? [])];
    }

    /** Заглушка произвольной команды: проверяет, что query() отдаёт полный клиент. */
    async scan(_cursor: string, ..._args: (string | number)[]): Promise<[string, string[]]> {
        this.commands.push('scan');
        return ['0', []];
    }

    async get(key: string): Promise<string | null> {
        this.commands.push('get');
        if (!this.#alive(key)) {
            return null;
        }
        return this.strings.get(key) ?? null;
    }

    async set(key: string, value: string): Promise<unknown> {
        this.commands.push('set');
        this.strings.set(key, value);
        this.#bump(key);
        return 'OK';
    }

    async del(key: string, ...keys: string[]): Promise<number> {
        this.commands.push('del');
        let removed = 0;
        for (const item of [key, ...keys]) {
            if (this.#deleteKey(item)) {
                removed++;
            }
        }
        return removed;
    }

    async zadd(key: string, score: number, member: string): Promise<number> {
        this.commands.push('zadd');
        this.#alive(key);
        let zset = this.zsets.get(key);
        if (!zset) {
            zset = new Map();
            this.zsets.set(key, zset);
        }
        const created = zset.has(member) ? 0 : 1;
        zset.set(member, score);
        this.#bump(key);
        return created;
    }

    async zrem(key: string, member: string): Promise<number> {
        this.commands.push('zrem');
        if (!this.#alive(key)) {
            return 0;
        }
        const zset = this.zsets.get(key);
        if (!zset || !zset.delete(member)) {
            return 0;
        }
        this.#bump(key);
        return 1;
    }

    async zrangebyscore(
        key: string,
        min: string | number,
        max: string | number,
        _limitToken: 'LIMIT',
        offset: number,
        count: number,
    ): Promise<string[]> {
        this.commands.push('zrangebyscore');
        if (!this.#alive(key)) {
            return [];
        }
        const minNumber = min === '-inf' ? Number.NEGATIVE_INFINITY : Number(min);
        const maxNumber = max === '+inf' ? Number.POSITIVE_INFINITY : Number(max);
        return [...(this.zsets.get(key) ?? [])]
            .filter(([, score]) => score >= minNumber && score <= maxNumber)
            .sort((left, right) => left[1] - right[1])
            .slice(offset, offset + count)
            .map(([member]) => member);
    }

    async pexpireat(key: string, timestampMs: number): Promise<number> {
        this.commands.push('pexpireat');
        if (!this.#alive(key)) {
            return 0;
        }
        this.expiries.set(key, timestampMs);
        this.#bump(key);
        return 1;
    }

    async persist(key: string): Promise<number> {
        this.commands.push('persist');
        if (!this.#alive(key)) {
            return 0;
        }
        const had = this.expiries.delete(key);
        if (had) {
            this.#bump(key);
        }
        return had ? 1 : 0;
    }

    async watch(...keys: string[]): Promise<unknown> {
        this.commands.push('watch');
        for (const key of keys) {
            this.#watched.set(key, this.#version(key));
        }
        return 'OK';
    }

    async unwatch(): Promise<unknown> {
        this.commands.push('unwatch');
        this.#watched.clear();
        return 'OK';
    }

    multi(): IRedisTransaction {
        this.commands.push('multi');
        return new MemoryTransaction(this);
    }

    /**
     * Выполняет транзакцию с проверкой версий ключей под `WATCH`.
     * @param ops Команды
     */
    async execTransaction(ops: readonly TOp[]): Promise<unknown[] | null> {
        this.commands.push('exec');
        if (this.#failNextExec) {
            this.#failNextExec = false;
            this.#watched.clear();
            return null;
        }
        for (const [key, version] of this.#watched) {
            if (this.#version(key) !== version) {
                this.#watched.clear();
                return null;
            }
        }
        this.#watched.clear();
        const results: unknown[] = [];
        for (const op of ops) {
            results.push([null, await this.#apply(op)]);
        }
        return results;
    }

    /**
     * Следующий `exec()` вернёт null, как при конфликте `WATCH`.
     */
    failNextExec(): void {
        this.#failNextExec = true;
    }

    /**
     * Меняет версию ключа — имитация записи другим клиентом.
     * @param key Ключ
     */
    touch(key: string): void {
        this.#bump(key);
    }

    /**
     * Испускает событие error, как ioredis при обрыве связи.
     * @param error Ошибка
     */
    emitError(error: Error): void {
        this.#errorListener?.(error);
    }

    /** Сколько раз вызывали connect(). */
    get connectCalls(): number {
        return this.#connectCalls;
    }

    /** Сколько раз вызывали quit() — проверка владения клиентом. */
    get quitCalls(): number {
        return this.#quitCalls;
    }

    /** Есть ли подписчик на error. */
    get hasErrorListener(): boolean {
        return this.#errorListener !== null;
    }

    /** Полная очистка данных — между тестами. */
    flushAll(): void {
        this.hashes.clear();
        this.sets.clear();
        this.zsets.clear();
        this.strings.clear();
        this.expiries.clear();
        this.#versions.clear();
        this.#watched.clear();
        this.commands.length = 0;
    }

    async #apply(op: TOp): Promise<unknown> {
        switch (op.type) {
            case 'hset':
                return this.hset(op.key, op.field, op.value);
            case 'hgetall':
                return this.hgetall(op.key);
            case 'sadd':
                return this.sadd(op.key, op.member);
            case 'srem':
                return this.srem(op.key, op.member);
            case 'del':
                return this.del(op.key);
            case 'zadd':
                return this.zadd(op.key, op.score, op.member);
            case 'zrem':
                return this.zrem(op.key, op.member);
            case 'pexpireat':
                return this.pexpireat(op.key, op.timestampMs);
            case 'persist':
                return this.persist(op.key);
            default:
                throw new Error('Неизвестная команда MemoryRedis');
        }
    }

    #version(key: string): number {
        return this.#versions.get(key) ?? 0;
    }

    #bump(key: string): void {
        this.#versions.set(key, this.#version(key) + 1);
    }

    #alive(key: string): boolean {
        const expireAt = this.expiries.get(key);
        if (expireAt !== undefined && expireAt <= Date.now()) {
            this.#deleteKey(key);
            return false;
        }
        return true;
    }

    #deleteKey(key: string): boolean {
        const existed =
            this.hashes.has(key) ||
            this.sets.has(key) ||
            this.zsets.has(key) ||
            this.strings.has(key)
                ? 1
                : 0;
        this.hashes.delete(key);
        this.sets.delete(key);
        this.zsets.delete(key);
        this.strings.delete(key);
        this.expiries.delete(key);
        if (existed) {
            this.#bump(key);
        }
        return existed === 1;
    }
}
