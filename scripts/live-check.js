/**
 * Проверка адаптера на живом Redis.
 *
 * Запуск: REDIS_URL=redis://127.0.0.1:6379/15 npm run live
 *
 * Скрипт не входит в npm-пакет и не запускается Jest: он проверяет настоящий
 * драйвер ioredis, WATCH/MULTI и сценарий бота целиком. Все ключи пишутся с
 * уникальным префиксом и удаляются в конце — общий Redis не очищается.
 */
'use strict';

const assert = require('node:assert/strict');
const { AppContext } = require('umbot');
const { AlisaAdapter } = require('umbot/plugins');
const { BotTest } = require('umbot/test');
const { RedisAdapter } = require('../dist');

const USER_RULES = [
    { name: ['userId'], type: 'string', max: 250 },
    { name: ['meta', 'data'], type: 'text' },
    { name: ['platform'], type: 'string' },
];

function users(query, data = null) {
    return {
        tableName: 'UsersData',
        primaryKeyName: 'userId',
        uniqueKeys: ['platform'],
        query,
        data,
        rules: USER_RULES,
    };
}

function createAdapter(url, prefix) {
    return new RedisAdapter({
        options: {
            connectionString: url,
            prefix,
            connectTimeout: 5000,
            commandTimeout: 5000,
        },
    });
}

/** Удаляет ключи только этого запуска. */
async function cleanup(adapter, prefix) {
    await adapter.query(async (client) => {
        let cursor = '0';
        do {
            const [next, keys] = await client.scan(
                cursor,
                'MATCH',
                `${encodeURIComponent(prefix)}:*`,
                'COUNT',
                200,
            );
            cursor = next;
            if (keys.length) {
                await client.del(...keys);
            }
        } while (cursor !== '0');
        return { status: true, data: null };
    });
}

async function checkContract(adapter) {
    assert.equal(
        await adapter.insert(users(null, { userId: '42', platform: 'telegram', data: 'tg' })),
        true,
    );
    assert.equal(
        await adapter.insert(users(null, { userId: '42', platform: 'vk', data: 'vk' })),
        true,
    );
    assert.equal(
        await adapter.insert(users(null, { userId: '42', platform: 'vk', data: 'dup' })),
        false,
        'занятый ключ должен отклоняться',
    );

    const tg = await adapter.select(users(null), { userId: '42', platform: 'telegram' }, true);
    const vk = await adapter.select(users(null), { userId: '42', platform: 'vk' }, true);
    assert.equal(tg.status, true);
    assert.equal(vk.status, true);
    assert.equal(tg.data.data, 'tg');
    assert.equal(vk.data.data, 'vk');

    assert.equal(
        await adapter.update(users({ userId: '42', platform: 'vk' }, { data: 'vk-new' })),
        true,
    );
    const updated = await adapter.select(users(null), { userId: '42', platform: 'vk' }, true);
    assert.equal(updated.data.data, 'vk-new');

    assert.equal(await adapter.remove(users({ userId: '42', platform: 'telegram' })), true);
    const removed = await adapter.select(users(null), { userId: '42', platform: 'telegram' }, true);
    assert.deepEqual(removed, { status: false });
    console.log('Контракт: составной ключ, занятый ключ, update и remove работают.');
}

async function checkBot(adapter) {
    const bot = new BotTest().use(new AlisaAdapter()).use(adapter);
    bot.addCommand('count', ['счёт'], (_, controller) => {
        const previous = controller.userData.count;
        const count = (typeof previous === 'number' ? previous : 0) + 1;
        controller.userData.count = count;
        controller.text = `Счёт: ${count}`;
    });
    const say = async (userId) => {
        const reply = await bot.simulate('счёт', {
            platform: 'alisa',
            userId,
            withDetails: true,
        });
        return reply.text;
    };
    try {
        assert.equal(await say('live-user'), 'Счёт: 1');
        assert.equal(await say('live-user'), 'Счёт: 2');
        assert.equal(await say('live-other'), 'Счёт: 1');
        console.log('Бот: состояние сохраняется и разделяется по пользователям.');
    } finally {
        // bot.close() закрывает очередь, платформы и DB-адаптер — тот же путь,
        // которым приложение завершается по SIGTERM.
        await bot.close();
    }
}

async function main() {
    const url = process.env.REDIS_URL;
    if (!url) {
        throw new Error(
            'REDIS_URL не задан. Укажите строку подключения, например ' +
                'REDIS_URL=redis://127.0.0.1:6379/15 npm run live',
        );
    }
    const prefix = `umbot-live-${process.pid}-${Date.now()}`;

    const contractAdapter = createAdapter(url, prefix);
    contractAdapter.init(new AppContext());
    if (!(await contractAdapter.connect())) {
        throw new Error('Не удалось подключиться к Redis по REDIS_URL.');
    }
    try {
        await checkContract(contractAdapter);
        await cleanup(contractAdapter, prefix);
    } finally {
        await contractAdapter.destroy();
    }

    const botAdapter = createAdapter(url, prefix);
    try {
        await checkBot(botAdapter);
    } finally {
        // bot.close() уже уничтожил адаптер, если сценарий дошёл до конца;
        // повторный destroy безопасен и закрывает подключение после сбоя.
        await botAdapter.destroy();
        const cleanupAdapter = createAdapter(url, prefix);
        cleanupAdapter.init(new AppContext());
        try {
            if (await cleanupAdapter.connect()) {
                await cleanup(cleanupAdapter, prefix);
            }
        } finally {
            await cleanupAdapter.destroy();
        }
    }
    console.log('Живой Redis: проверки пройдены.');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
