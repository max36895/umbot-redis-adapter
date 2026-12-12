import { AppContext } from 'umbot';
import Redis from 'ioredis';
import { RedisAdapter } from '../src';
import { MemoryRedis } from './helpers/MemoryRedis';

jest.mock('ioredis');

const RedisMock = Redis as unknown as jest.Mock;

describe('конфигурация подключения', () => {
    let fake: MemoryRedis;

    beforeEach(() => {
        fake = new MemoryRedis();
        RedisMock.mockReset();
        RedisMock.mockImplementation(() => fake);
    });

    function create(config?: ConstructorParameters<typeof RedisAdapter>[0]): RedisAdapter {
        const adapter = new RedisAdapter(config);
        adapter.init(new AppContext());
        return adapter;
    }

    it('передаёт host, port, пользователя, пароль и номер базы', async () => {
        const adapter = create({
            host: 'redis.local',
            user: 'user',
            pass: 'secret',
            database: '2',
            options: {
                port: 6380,
                connectTimeout: 1234,
                commandTimeout: 2345,
                maxRetriesPerRequest: 5,
            },
        });
        try {
            expect(await adapter.connect()).toBe(true);
            expect(RedisMock).toHaveBeenCalledTimes(1);
            expect(RedisMock.mock.calls[0][0]).toMatchObject({
                host: 'redis.local',
                port: 6380,
                username: 'user',
                password: 'secret',
                db: 2,
                connectTimeout: 1234,
                commandTimeout: 2345,
                maxRetriesPerRequest: 5,
                lazyConnect: true,
            });
        } finally {
            await adapter.destroy();
        }
    });

    it('передаёт строку connectionString первым аргументом ioredis', async () => {
        const adapter = create({
            options: { connectionString: 'redis://user:pass@redis.local:6380/3' },
        });
        try {
            expect(await adapter.connect()).toBe(true);
            expect(RedisMock.mock.calls[0][0]).toBe('redis://user:pass@redis.local:6380/3');
        } finally {
            await adapter.destroy();
        }
    });

    it('берёт адрес из REDIS_URL', async () => {
        const saved = process.env.REDIS_URL;
        process.env.REDIS_URL = 'redis://env.local:6379/4';
        const adapter = create();
        try {
            expect(await adapter.connect()).toBe(true);
            expect(RedisMock.mock.calls[0][0]).toBe('redis://env.local:6379/4');
        } finally {
            await adapter.destroy();
            if (saved === undefined) {
                delete process.env.REDIS_URL;
            } else {
                process.env.REDIS_URL = saved;
            }
        }
    });

    it('явный host важнее REDIS_URL', async () => {
        const saved = process.env.REDIS_URL;
        process.env.REDIS_URL = 'redis://env.local:6379/4';
        const adapter = create({ host: 'explicit.local', options: { port: 6381 } });
        try {
            expect(await adapter.connect()).toBe(true);
            expect(RedisMock.mock.calls[0][0]).toMatchObject({
                host: 'explicit.local',
                port: 6381,
            });
        } finally {
            await adapter.destroy();
            if (saved === undefined) {
                delete process.env.REDIS_URL;
            } else {
                process.env.REDIS_URL = saved;
            }
        }
    });

    it('закрывает созданный клиент и не закрывает переданный', async () => {
        const owned = create({ host: 'redis.local' });
        expect(await owned.connect()).toBe(true);
        await owned.destroy();
        expect(fake.quitCalls).toBe(1);

        const injected = create({ options: { client: fake } });
        fake.status = 'ready';
        expect(await injected.connect()).toBe(true);
        await injected.destroy();
        expect(fake.quitCalls).toBe(1);
    });

    it('не создаёт клиент при некорректном номере базы', async () => {
        const adapter = create({ host: 'redis.local', database: 'abc' });
        expect(await adapter.connect()).toBe(false);
        expect(RedisMock).not.toHaveBeenCalled();
        await adapter.destroy();
    });

    it('закрывает собственный клиент при сбое подключения', async () => {
        const log = jest
            .spyOn(AppContext.prototype, 'logError')
            .mockImplementation(() => undefined);
        jest.spyOn(fake, 'connect').mockRejectedValueOnce(new Error('boom'));
        const adapter = create({
            host: 'redis.local',
            options: { connectTimeout: 100, commandTimeout: 100 },
        });
        try {
            expect(await adapter.connect()).toBe(false);
            expect(fake.quitCalls).toBe(1);
        } finally {
            await adapter.destroy();
            log.mockRestore();
        }
    });

    it('переживает сбой QUIT при закрытии', async () => {
        const log = jest.spyOn(AppContext.prototype, 'logWarn').mockImplementation(() => undefined);
        const adapter = create({ host: 'redis.local' });
        expect(await adapter.connect()).toBe(true);
        jest.spyOn(fake, 'quit').mockRejectedValueOnce(new Error('gone'));
        try {
            await expect(adapter.destroy()).resolves.toBeUndefined();
            expect(fake.status).toBe('end');
        } finally {
            log.mockRestore();
        }
    });
});
