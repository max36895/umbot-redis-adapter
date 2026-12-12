import type { Cluster } from 'ioredis';
import type { IRedisClient } from '../src';

describe('типы клиентов', () => {
    it('кластерный клиент ioredis подходит для options.client', () => {
        // Проверка на этапе компиляции: README обещает передачу Redis.Cluster.
        const toClient = (cluster: Cluster): IRedisClient => cluster;
        expect(typeof toClient).toBe('function');
    });
});
