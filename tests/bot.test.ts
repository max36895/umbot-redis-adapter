import { AlisaAdapter } from 'umbot/plugins';
import { BotTest } from 'umbot/test';
import { RedisAdapter } from '../src';
import { MemoryRedis } from './helpers/MemoryRedis';

async function createBot(redis: MemoryRedis): Promise<BotTest> {
    const bot = new BotTest()
        .use(new AlisaAdapter())
        .use(new RedisAdapter({ options: { client: redis } }));
    bot.addCommand('count', ['счёт'], (_, controller) => {
        const previous = controller.userData.count;
        const count = (typeof previous === 'number' ? previous : 0) + 1;
        controller.userData.count = count;
        controller.text = `Счёт: ${count}`;
    });
    return bot;
}

async function say(bot: BotTest, query: string, userId: string): Promise<string> {
    const answer = await bot.simulate(query, {
        platform: 'alisa',
        userId,
        withDetails: true,
    });
    return (answer as { text: string }).text;
}

describe('RedisAdapter в сценарии бота', () => {
    it('сохраняет состояние между запросами и перезапусками', async () => {
        const redis = new MemoryRedis();
        const first = await createBot(redis);
        try {
            expect(await say(first, 'счёт', 'first-user')).toBe('Счёт: 1');
            expect(await say(first, 'счёт', 'first-user')).toBe('Счёт: 2');
            expect(await say(first, 'счёт', 'second-user')).toBe('Счёт: 1');
        } finally {
            await first.close();
        }

        // Новый процесс: клиент передан приложением, поэтому данные в Redis
        // остаются, а адаптер при подключении видит их.
        const second = await createBot(redis);
        try {
            expect(await say(second, 'счёт', 'first-user')).toBe('Счёт: 3');
            expect(await say(second, 'счёт', 'second-user')).toBe('Счёт: 2');
        } finally {
            await second.close();
        }
        expect(redis.quitCalls).toBe(0);
    });
});
