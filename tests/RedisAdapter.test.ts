import { AppContext, DB_TABLES_SCHEMA } from 'umbot';
import type { IDbTableSchema, IQuery, IQueryData } from 'umbot';
import { RedisAdapter } from '../src';
import { buildTableKeys, indexKeyHash, rowKeyHash } from '../src/keys';
import { MemoryRedis } from './helpers/MemoryRedis';

const USER_RULES = [
    { name: ['userId'], type: 'string' as const, max: 250 },
    { name: ['meta', 'data'], type: 'text' as const },
    { name: ['platform'], type: 'string' as const },
];

const IMAGE_RULES = [
    { name: ['imageToken', 'path'], type: 'string' as const, max: 150 },
    { name: ['platform'], type: 'string' as const },
];

/** Запрос в том виде, в каком его строит модель UsersData. */
function users(query: IQueryData | null, data: IQueryData | null = null): IQuery {
    return {
        tableName: 'UsersData',
        primaryKeyName: 'userId',
        uniqueKeys: ['platform'],
        query,
        data,
        rules: USER_RULES,
    };
}

/** Запрос в том виде, в каком его строит модель ImageTokens. */
function images(query: IQueryData | null, data: IQueryData | null = null): IQuery {
    return {
        tableName: 'ImageTokens',
        primaryKeyName: 'imageToken',
        uniqueKeys: [],
        query,
        data,
        rules: IMAGE_RULES,
    };
}

/** Своя таблица приложения: поиск по author должен идти по индексу. */
const NOTES: IDbTableSchema = {
    tableName: 'Notes',
    primaryKeyName: 'id',
    uniqueKeys: [],
    fields: {
        id: { type: 'string' },
        author: { type: 'string' },
        text: { type: 'text' },
    },
    indexes: [['author']],
};

function notes(query: IQueryData | null, data: IQueryData | null = null): IQuery {
    return {
        tableName: 'Notes',
        primaryKeyName: 'id',
        uniqueKeys: [],
        query,
        data,
        rules: [],
    };
}

function documents(query: IQueryData | null, data: IQueryData | null = null): IQuery {
    return {
        tableName: 'DocumentTokens',
        primaryKeyName: 'id',
        uniqueKeys: [],
        query,
        data,
        rules: [{ name: ['id', 'token'], type: 'string', max: 150 }],
    };
}

describe('RedisAdapter', () => {
    let redis: MemoryRedis;
    let context: AppContext;
    let adapter: RedisAdapter;

    async function createAdapter(): Promise<RedisAdapter> {
        const created = new RedisAdapter({ options: { client: redis } });
        created.init(context);
        await created.connect();
        return created;
    }

    beforeEach(async () => {
        redis = new MemoryRedis();
        context = new AppContext();
        adapter = await createAdapter();
    });

    afterEach(async () => {
        await adapter.destroy();
    });

    describe('подключение', () => {
        it('публикует формат базы и клиент в контексте', () => {
            expect(adapter.dbFormat).toBe('redis');
            expect(context.database.databaseInfo?.redisClient).toBe(redis);
            expect(redis.hasErrorListener).toBe(true);
        });

        it('не закрывает клиент, переданный приложением', async () => {
            await adapter.destroy();
            expect(redis.quitCalls).toBe(0);
            expect(redis.hasErrorListener).toBe(false);
        });

        it('дедуплицирует конкурентные connect()', async () => {
            redis.status = 'wait';
            await adapter.destroy();
            const before = redis.connectCalls;
            const results = await Promise.all([adapter.connect(), adapter.connect()]);
            expect(results).toEqual([true, true]);
            expect(redis.connectCalls - before).toBe(1);
        });

        it('возвращает false без адреса подключения', async () => {
            const saved = process.env.REDIS_URL;
            delete process.env.REDIS_URL;
            const bare = new RedisAdapter();
            bare.init(new AppContext());
            try {
                expect(await bare.connect()).toBe(false);
            } finally {
                await bare.destroy();
                if (saved !== undefined) {
                    process.env.REDIS_URL = saved;
                }
            }
        });

        it('возвращает false при некорректном порте', async () => {
            const saved = process.env.REDIS_URL;
            delete process.env.REDIS_URL;
            const bad = new RedisAdapter({ host: '127.0.0.1', options: { port: 0 } });
            bad.init(new AppContext());
            try {
                expect(await bad.connect()).toBe(false);
            } finally {
                await bad.destroy();
                if (saved !== undefined) {
                    process.env.REDIS_URL = saved;
                }
            }
        });

        it('отвечает isConnected по PING', async () => {
            expect(await adapter.isConnected()).toBe(true);
            redis.status = 'end';
            expect(await adapter.isConnected()).toBe(false);
        });

        it('не зовёт connect у уже готового клиента', async () => {
            redis.status = 'ready';
            const before = redis.connectCalls;
            expect(await adapter.connect()).toBe(true);
            expect(redis.connectCalls).toBe(before);
        });

        it('разделяет ботов по префиксу ключей', async () => {
            const other = new RedisAdapter({ options: { client: redis, prefix: 'other' } });
            other.init(new AppContext());
            await other.connect();
            try {
                await other.insert(users(null, { userId: '7', platform: 'tg', data: 'other' }));
                expect(
                    await other.select(users(null), { userId: '7', platform: 'tg' }, true),
                ).toMatchObject({ status: true });
                expect(
                    await adapter.select(users(null), { userId: '7', platform: 'tg' }, true),
                ).toEqual({ status: false });
            } finally {
                await other.destroy();
            }
        });

        it('переживает повторный destroy', async () => {
            await adapter.destroy();
            await expect(adapter.destroy()).resolves.toBeUndefined();
        });
    });

    describe('чтение и запись', () => {
        it('разделяет один userId по платформам', async () => {
            await adapter.insert(users(null, { userId: '42', platform: 'telegram', data: 'tg' }));
            await adapter.insert(users(null, { userId: '42', platform: 'vk', data: 'vk' }));

            const tg = await adapter.select(
                users(null),
                { userId: '42', platform: 'telegram' },
                true,
            );
            const vk = await adapter.select(users(null), { userId: '42', platform: 'vk' }, true);

            expect(tg).toEqual({
                status: true,
                data: { userId: '42', platform: 'telegram', data: 'tg' },
            });
            expect(vk).toEqual({
                status: true,
                data: { userId: '42', platform: 'vk', data: 'vk' },
            });
        });

        it('возвращает одну запись объектом, а список — массивом', async () => {
            await adapter.insert(users(null, { userId: '1', platform: 'tg', data: 'a' }));
            await adapter.insert(users(null, { userId: '2', platform: 'tg', data: 'b' }));

            const one = await adapter.select(users(null), { userId: '1', platform: 'tg' }, true);
            const many = await adapter.select(users(null), null, false);

            expect(one.status).toBe(true);
            expect(Array.isArray(one.data)).toBe(false);
            expect(many.status).toBe(true);
            expect(many.data).toHaveLength(2);
        });

        it('на пустой выборке возвращает status: false без error', async () => {
            const one = await adapter.select(users(null), { userId: 'нет', platform: 'tg' }, true);
            const many = await adapter.select(users(null), { platform: 'tg' }, false);
            expect(one).toEqual({ status: false });
            expect(many).toEqual({ status: false });
        });

        it('не перезаписывает занятый ключ', async () => {
            const request = users(null, { userId: '42', platform: 'tg', data: 'first' });
            expect(await adapter.insert(request)).toBe(true);
            const second = users(null, { userId: '42', platform: 'tg', data: 'second' });
            expect(await adapter.insert(second)).toBe(false);
            expect(
                await adapter.select(users(null), { userId: '42', platform: 'tg' }, true),
            ).toEqual({ status: true, data: { userId: '42', platform: 'tg', data: 'first' } });
        });

        it('повторяет вставку после конфликта WATCH', async () => {
            redis.failNextExec();
            expect(
                await adapter.insert(users(null, { userId: '42', platform: 'tg', data: 'a' })),
            ).toBe(true);
            const found = await adapter.select(users(null), { userId: '42', platform: 'tg' }, true);
            expect(found.status).toBe(true);
        });

        it('обновляет только переданные поля и не трогает другие строки', async () => {
            await adapter.insert(
                users(null, { userId: '42', platform: 'telegram', data: 'tg', meta: 'm' }),
            );
            await adapter.insert(users(null, { userId: '42', platform: 'vk', data: 'vk' }));

            const ok = await adapter.update(
                users(
                    { userId: '42', platform: 'vk' },
                    { userId: '42', platform: 'vk', data: 'vk-new' },
                ),
            );
            expect(ok).toBe(true);

            expect(
                await adapter.select(users(null), { userId: '42', platform: 'telegram' }, true),
            ).toEqual({
                status: true,
                data: { userId: '42', platform: 'telegram', data: 'tg', meta: 'm' },
            });
            expect(
                await adapter.select(users(null), { userId: '42', platform: 'vk' }, true),
            ).toEqual({
                status: true,
                data: { userId: '42', platform: 'vk', data: 'vk-new' },
            });
        });

        it('сохраняет поля, которых нет в частичном UPDATE', async () => {
            await adapter.insert(
                users(null, { userId: '42', platform: 'tg', data: 'old', meta: 'meta' }),
            );
            await adapter.update(users({ userId: '42', platform: 'tg' }, { data: 'new' }));
            const found = await adapter.select(users(null), { userId: '42', platform: 'tg' }, true);
            expect(found.data).toEqual({
                userId: '42',
                platform: 'tg',
                data: 'new',
                meta: 'meta',
            });
        });

        it('не обновляет строку, если не совпало дополнительное условие', async () => {
            await adapter.insert(users(null, { userId: '42', platform: 'tg', data: 'old' }));
            const ok = await adapter.update(
                users({ userId: '42', platform: 'tg', data: 'other' }, { data: 'new' }),
            );
            expect(ok).toBe(true);
            const found = await adapter.select(users(null), { userId: '42', platform: 'tg' }, true);
            expect(found.data).toEqual({ userId: '42', platform: 'tg', data: 'old' });
        });

        it('отклоняет смену ключевого поля', async () => {
            await adapter.insert(users(null, { userId: '42', platform: 'tg', data: 'old' }));
            const ok = await adapter.update(
                users({ userId: '42', platform: 'tg' }, { platform: 'vk', data: 'new' }),
            );
            expect(ok).toBe(false);
            const found = await adapter.select(users(null), { userId: '42', platform: 'tg' }, true);
            expect(found.data).toEqual({ userId: '42', platform: 'tg', data: 'old' });
        });

        it('не выполняет UPDATE и DELETE без условия', async () => {
            await adapter.insert(users(null, { userId: '42', platform: 'tg', data: 'old' }));
            expect(await adapter.update(users(null, { data: 'new' }))).toBe(false);
            expect(await adapter.remove(users(null))).toBe(false);
            const found = await adapter.select(users(null), { userId: '42', platform: 'tg' }, true);
            expect(found.status).toBe(true);
        });

        it('удаляет строку по составному ключу', async () => {
            await adapter.insert(users(null, { userId: '42', platform: 'tg', data: 'tg' }));
            await adapter.insert(users(null, { userId: '42', platform: 'vk', data: 'vk' }));
            expect(await adapter.remove(users({ userId: '42', platform: 'tg' }))).toBe(true);
            expect(
                await adapter.select(users(null), { userId: '42', platform: 'tg' }, true),
            ).toEqual({ status: false });
            expect(
                await adapter.select(users(null), { userId: '42', platform: 'vk' }, true),
            ).toMatchObject({ status: true });
        });

        it('save вставляет новую строку и обновляет существующую', async () => {
            expect(
                await adapter.save(
                    users(null, { userId: '1', platform: 'tg', data: 'first' }),
                    true,
                ),
            ).toBe(true);
            expect(
                await adapter.save(
                    users({ userId: '1', platform: 'tg' }, { data: 'second' }),
                    false,
                ),
            ).toBe(true);
            expect(
                await adapter.select(users(null), { userId: '1', platform: 'tg' }, true),
            ).toEqual({ status: true, data: { userId: '1', platform: 'tg', data: 'second' } });
        });

        it('находит строку по вторичному индексу и поддерживает его при UPDATE', async () => {
            await adapter.insert(
                images(null, { imageToken: 'img1', path: '/a.png', platform: 'tg' }),
            );
            expect(
                await adapter.select(images(null), { path: '/a.png', platform: 'tg' }, true),
            ).toMatchObject({ status: true, data: { imageToken: 'img1' } });
            expect(redis.commands).toContain('sscan');

            expect(
                await adapter.update(
                    images(
                        { imageToken: 'img1' },
                        { imageToken: 'img1', path: '/b.png', platform: 'tg' },
                    ),
                ),
            ).toBe(true);

            expect(
                await adapter.select(images(null), { path: '/a.png', platform: 'tg' }, true),
            ).toEqual({ status: false });
            expect(
                await adapter.select(images(null), { path: '/b.png', platform: 'tg' }, true),
            ).toMatchObject({ status: true, data: { imageToken: 'img1' } });
        });

        it('находит строки по префиксу составного индекса', async () => {
            await adapter.insert(
                images(null, { imageToken: 'img1', path: '/a.png', platform: 'tg' }),
            );
            const result = await adapter.select(images(null), { platform: 'tg' }, false);
            expect(result).toMatchObject({
                status: true,
                data: [{ imageToken: 'img1', path: '/a.png', platform: 'tg' }],
            });
        });

        it('находит обе платформы по префиксу ключа userId', async () => {
            await adapter.insert(users(null, { userId: '42', platform: 'telegram', data: 'tg' }));
            await adapter.insert(users(null, { userId: '42', platform: 'vk', data: 'vk' }));
            const result = await adapter.select(users(null), { userId: '42' }, false);
            expect((result.data as IQueryData[]).map((row) => row.platform).sort()).toEqual([
                'telegram',
                'vk',
            ]);
        });

        it('убирает висячий участник индекса, если строка исчезла', async () => {
            await adapter.insert(
                images(null, { imageToken: 'img1', path: '/a.png', platform: 'tg' }),
            );
            const keys = buildTableKeys('umbot', 'ImageTokens');
            const rowKey = keys.row(rowKeyHash(['imageToken'], ['img1']));
            redis.hashes.delete(rowKey);

            const found = await adapter.select(images(null), { platform: 'tg' }, false);
            expect(found).toEqual({ status: false });
            const indexKey = buildTableKeys('umbot', 'ImageTokens').index(
                indexKeyHash(['platform'], ['tg']),
            );
            expect(redis.sets.get(indexKey)?.size).toBe(0);
        });

        it('ставит TTL по правилу таблицы и снимает его при null', async () => {
            const expireAt = Date.now() + 60_000;
            await adapter.insert(
                documents(null, {
                    id: 'doc1',
                    token: 't',
                    expiresAt: new Date(expireAt).toISOString(),
                }),
            );
            const keys = buildTableKeys('umbot', 'DocumentTokens');
            const rowKey = keys.row(rowKeyHash(['id'], ['doc1']));
            expect(redis.expiries.get(rowKey)).toBe(expireAt);
            expect(redis.zsets.get(keys.expires)?.get(rowKey)).toBe(expireAt);

            await adapter.update(
                documents({ id: 'doc1' }, { id: 'doc1', expiresAt: null, token: 't2' }),
            );
            expect(redis.expiries.has(rowKey)).toBe(false);
            expect(redis.zsets.get(keys.expires)?.has(rowKey)).toBe(false);
            expect(await adapter.select(documents(null), { id: 'doc1' }, true)).toMatchObject({
                status: true,
                data: { id: 'doc1', token: 't2', expiresAt: null },
            });
        });

        it('скрывает строку после истечения TTL и убирает её из множества строк', async () => {
            await adapter.insert(
                documents(null, {
                    id: 'doc1',
                    token: 't',
                    expiresAt: new Date(Date.now() + 60_000).toISOString(),
                }),
            );
            const keys = buildTableKeys('umbot', 'DocumentTokens');
            const rowKey = keys.row(rowKeyHash(['id'], ['doc1']));
            expect(redis.sets.get(keys.rows)?.has(rowKey)).toBe(true);
            redis.expiries.set(rowKey, Date.now() - 1);

            expect(await adapter.select(documents(null), { id: 'doc1' }, true)).toEqual({
                status: false,
            });
            expect(redis.sets.get(keys.rows)?.has(rowKey)).toBe(false);
        });

        it('убирает истёкшие строки из rows и expires при ensureSchema', async () => {
            await adapter.insert(
                documents(null, {
                    id: 'doc1',
                    token: 't',
                    expiresAt: new Date(Date.now() - 1000).toISOString(),
                }),
            );
            const keys = buildTableKeys('umbot', 'DocumentTokens');
            const rowKey = keys.row(rowKeyHash(['id'], ['doc1']));
            expect(redis.sets.get(keys.rows)?.has(rowKey)).toBe(true);
            expect(redis.zsets.get(keys.expires)?.has(rowKey)).toBe(true);

            expect(await adapter.ensureSchema(DB_TABLES_SCHEMA)).toBe(true);
            expect(redis.sets.get(keys.rows)?.has(rowKey)).toBe(false);
            expect(redis.zsets.get(keys.expires)?.has(rowKey)).toBe(false);
        });
    });

    describe('условия выборки', () => {
        async function seed(): Promise<void> {
            for (const [id, age, name] of [
                ['1', 18, 'Анна'],
                ['2', 25, 'Иван'],
                ['3', 40, 'Ольга'],
            ] as const) {
                await adapter.insert({
                    tableName: 'People',
                    primaryKeyName: 'id',
                    uniqueKeys: [],
                    query: null,
                    data: { id, age, name },
                    rules: [],
                });
            }
        }

        function people(where: IQueryData | null): IQuery {
            return {
                tableName: 'People',
                primaryKeyName: 'id',
                uniqueKeys: [],
                query: where,
                data: null,
                rules: [],
            };
        }

        it('поддерживает операторы сравнения', async () => {
            await seed();
            const older = await adapter.select(
                people({ age: { $gt: 18 } }),
                { age: { $gt: 18 } },
                false,
            );
            const inList = await adapter.select(
                people({ name: { $in: ['Иван', 'Ольга'] } }),
                { name: { $in: ['Иван', 'Ольга'] } },
                false,
            );
            const notAnna = await adapter.select(
                people({ name: { $ne: 'Анна' } }),
                { name: { $ne: 'Анна' } },
                false,
            );
            expect((older.data as IQueryData[]).map((row) => row.id).sort()).toEqual(['2', '3']);
            expect((inList.data as IQueryData[]).map((row) => row.id).sort()).toEqual(['2', '3']);
            expect((notAnna.data as IQueryData[]).map((row) => row.id).sort()).toEqual(['2', '3']);
        });

        it('возвращает ошибку на неизвестном операторе', async () => {
            const result = await adapter.select(
                people({ age: { $where: 'x' } }),
                { age: { $where: 'x' } },
                true,
            );
            expect(result.status).toBe(false);
            expect(result.error).toMatch(/\$where/);
        });

        it('не выполняет UPDATE с неизвестным оператором', async () => {
            await seed();
            const ok = await adapter.update({
                tableName: 'People',
                primaryKeyName: 'id',
                uniqueKeys: [],
                query: { age: { $where: 'x' } },
                data: { name: 'x' },
                rules: [],
            });
            expect(ok).toBe(false);
        });

        it('отклоняет ключи прототипа в данных', async () => {
            const data = JSON.parse('{"id":"1","__proto__":{"x":1}}') as IQueryData;
            expect(
                await adapter.insert({
                    tableName: 'People',
                    primaryKeyName: 'id',
                    uniqueKeys: [],
                    query: null,
                    data,
                    rules: [],
                }),
            ).toBe(false);
        });
    });

    describe('правила модели', () => {
        function custom(data: IQueryData, rules: IQuery['rules'], tableName = 'Custom'): IQuery {
            return { tableName, primaryKeyName: 'id', uniqueKeys: [], query: null, data, rules };
        }

        it('обрезает неключевые строки по max', async () => {
            await adapter.insert(
                custom({ id: '1', text: 'abcdefgh' }, [{ name: ['text'], type: 'string', max: 5 }]),
            );
            const found = await adapter.select(
                custom({ id: '1' }, [] as IQuery['rules']),
                { id: '1' },
                true,
            );
            expect((found.data as IQueryData).text).toMatch(/^ab/);
            expect(((found.data as IQueryData).text as string).length).toBeLessThanOrEqual(5);
        });

        it('приводит числовые поля и отклоняет нечисло', async () => {
            await adapter.insert(custom({ id: '1', age: '42' }, [{ name: ['age'], type: 'int' }]));
            const found = await adapter.select(
                custom({ id: '1' }, [] as IQuery['rules']),
                { id: '1' },
                true,
            );
            expect((found.data as IQueryData).age).toBe(42);

            expect(
                await adapter.insert(
                    custom({ id: '2', age: 'abc' }, [{ name: ['age'], type: 'int' }]),
                ),
            ).toBe(false);
        });

        it('отклоняет ключ длиннее max', async () => {
            const longId = 'x'.repeat(251);
            expect(
                await adapter.insert(users(null, { userId: longId, platform: 'tg', data: 'a' })),
            ).toBe(false);
        });

        it('отклоняет значения, которые JSON не сохранит', async () => {
            expect(await adapter.insert(custom({ id: '1', value: Number.NaN }, []))).toBe(false);
            expect(
                await adapter.insert(
                    custom({ id: '2', value: (() => 1) as unknown as string }, []),
                ),
            ).toBe(false);
        });

        it('хранит вложенные объекты', async () => {
            await adapter.insert(custom({ id: '1', value: { a: [1, 2], b: null } }, []));
            const found = await adapter.select(
                custom({ id: '1' }, [] as IQuery['rules']),
                { id: '1' },
                true,
            );
            expect(found.data).toEqual({ id: '1', value: { a: [1, 2], b: null } });
        });
    });

    describe('ensureSchema', () => {
        it('пересобирает индекс для строк, записанных без схемы', async () => {
            await adapter.insert(notes(null, { id: '1', author: 'anna', text: 'hello' }));
            // До ensureSchema схема Notes неизвестна: выборка идёт перебором.
            expect(await adapter.select(notes(null), { author: 'anna' }, true)).toMatchObject({
                status: true,
                data: { id: '1', author: 'anna', text: 'hello' },
            });

            const commandsBefore = redis.commands.length;
            expect(await adapter.ensureSchema([NOTES])).toBe(true);
            redis.commands.length = commandsBefore;

            expect(await adapter.select(notes(null), { author: 'anna' }, true)).toMatchObject({
                status: true,
                data: { id: '1', author: 'anna', text: 'hello' },
            });
            expect(redis.commands).toContain('sscan');
        });

        it('идемпотентен и не сбрасывает другие таблицы', async () => {
            await adapter.ensureSchema([NOTES]);
            await adapter.ensureSchema([NOTES]);
            expect(await adapter.ensureSchema([NOTES])).toBe(true);
            await adapter.insert(notes(null, { id: '1', author: 'anna', text: 'x' }));
            expect(await adapter.select(notes(null), { author: 'anna' }, true)).toMatchObject({
                status: true,
            });
        });

        it('пересобирает индексы после повреждения описания', async () => {
            expect(await adapter.ensureSchema([NOTES])).toBe(true);
            await adapter.insert(notes(null, { id: '1', author: 'anna', text: 'x' }));
            const keys = buildTableKeys('umbot', 'Notes');
            redis.strings.set(keys.schema, '{ broken');

            expect(await adapter.ensureSchema([NOTES])).toBe(true);
            expect(await adapter.select(notes(null), { author: 'anna' }, true)).toMatchObject({
                status: true,
            });
        });

        it('возвращает true на пустом списке таблиц', async () => {
            expect(await adapter.ensureSchema([])).toBe(true);
        });
    });

    describe('ошибки', () => {
        it('превращает сбой драйвера в status: false с error', async () => {
            const spy = jest
                .spyOn(redis, 'hgetall')
                .mockRejectedValueOnce(new Error('connection lost'));
            const result = await adapter.select(users(null), { userId: '1', platform: 'tg' }, true);
            expect(result).toEqual({ status: false, error: 'connection lost' });
            spy.mockRestore();
        });

        it('возвращает false при ошибке записи', async () => {
            const spy = jest
                .spyOn(redis, 'exists')
                .mockRejectedValueOnce(new Error('connection lost'));
            expect(
                await adapter.insert(users(null, { userId: '1', platform: 'tg', data: 'a' })),
            ).toBe(false);
            spy.mockRestore();
        });

        it('не пишет ошибки в консоль и не роняет процесс при событии error', () => {
            const warn = jest.spyOn(context, 'logError').mockImplementation(() => undefined);
            expect(() => redis.emitError(new Error('socket closed'))).not.toThrow();
            expect(warn).toHaveBeenCalled();
            warn.mockRestore();
        });

        it('выполняет произвольный запрос через query()', async () => {
            const result = await adapter.query(async (client) => {
                await client.hset('custom', 'a', '1');
                const [cursor, keys] = await client.scan('0');
                return { status: true, data: { ok: true, cursor, count: keys.length } };
            });
            expect(result).toEqual({ ok: true, cursor: '0', count: 0 });

            const failed = await adapter.query(async () => ({ status: false, error: 'boom' }));
            expect(failed).toBeNull();
        });

        it('без connect возвращает ошибки контракта', async () => {
            const ctx = new AppContext();
            const log = jest.spyOn(ctx, 'logError').mockImplementation(() => undefined);
            const offline = new RedisAdapter({ options: { client: redis } });
            offline.init(ctx);
            try {
                expect(await offline.select(users(null), { userId: '1' }, true)).toEqual({
                    status: false,
                    error: 'Нет подключения к базе данных',
                });
                expect(
                    await offline.insert(users(null, { userId: '1', platform: 'tg', data: 'a' })),
                ).toBe(false);
                expect(await offline.update(users({ userId: '1' }, { data: 'a' }))).toBe(false);
                expect(await offline.remove(users({ userId: '1' }))).toBe(false);
                expect(await offline.ensureSchema([NOTES])).toBe(false);
                expect(await offline.isConnected()).toBe(false);
                expect(await offline.query(async () => ({ status: true, data: {} }))).toBeNull();
            } finally {
                await offline.destroy();
                log.mockRestore();
            }
        });

        it('возвращает ошибку на повреждённую или зарезервированную запись из Redis', async () => {
            const keys = buildTableKeys('umbot', 'UsersData');
            const rowKey = keys.row(rowKeyHash(['userId', 'platform'], ['1', 'tg']));
            const log = jest.spyOn(context, 'logError').mockImplementation(() => undefined);
            try {
                redis.hashes.set(
                    rowKey,
                    new Map([
                        ['userId', '"1"'],
                        ['platform', '"tg"'],
                        ['data', '{bad json'],
                    ]),
                );
                const corrupted = await adapter.select(
                    users(null),
                    { userId: '1', platform: 'tg' },
                    true,
                );
                expect(corrupted.status).toBe(false);
                expect(corrupted.error).toMatch(/Повреждённое/);

                redis.hashes.set(
                    rowKey,
                    new Map([
                        ['userId', '"1"'],
                        ['__proto__', '{"polluted":true}'],
                    ]),
                );
                const reserved = await adapter.select(
                    users(null),
                    { userId: '1', platform: 'tg' },
                    true,
                );
                expect(reserved.status).toBe(false);
                expect(reserved.error).toMatch(/зарезервированное/);
            } finally {
                log.mockRestore();
            }
        });

        it('отклоняет UPDATE с пустым ключевым полем', async () => {
            await adapter.insert(users(null, { userId: '42', platform: 'tg', data: 'a' }));
            expect(
                await adapter.update(
                    users({ userId: '42', platform: 'tg' }, { userId: null, data: 'b' }),
                ),
            ).toBe(false);
        });

        it('update и remove исчезнувшей строки убирают её из множества строк', async () => {
            const keys = buildTableKeys('umbot', 'UsersData');
            const rowKey = keys.row(rowKeyHash(['userId', 'platform'], ['1', 'tg']));
            await adapter.insert(users(null, { userId: '1', platform: 'tg', data: 'a' }));
            redis.hashes.delete(rowKey);
            expect(
                await adapter.update(users({ userId: '1', platform: 'tg' }, { data: 'b' })),
            ).toBe(true);
            expect(redis.sets.get(keys.rows)?.has(rowKey)).toBe(false);

            await adapter.insert(users(null, { userId: '1', platform: 'tg', data: 'a' }));
            redis.hashes.delete(rowKey);
            expect(await adapter.remove(users({ userId: '1', platform: 'tg' }))).toBe(true);
            expect(redis.sets.get(keys.rows)?.has(rowKey)).toBe(false);
        });
    });
});
