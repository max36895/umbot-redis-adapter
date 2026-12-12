import {
    collectIndexKeys,
    findIndexPrefix,
    indexValue,
    isReservedField,
    matchesRow,
    parseTimestamp,
    QueryValidationError,
    scalarEquals,
    SUPPORTED_OPERATORS,
    ttlExpireAt,
} from '../src/query';
import { indexKeyHash, keyValueToString } from '../src/keys';

describe('query helpers', () => {
    describe('scalarEquals', () => {
        it('приводит число и его строку к одному значению', () => {
            expect(scalarEquals(42, '42')).toBe(true);
            expect(scalarEquals('42', 42)).toBe(true);
            expect(scalarEquals(42, 43)).toBe(false);
        });

        it('не смешивает null с отсутствием значения и со строкой «null»', () => {
            expect(scalarEquals(null, null)).toBe(true);
            expect(scalarEquals(null, undefined)).toBe(false);
            expect(scalarEquals(null, 'null')).toBe(false);
        });

        it('не считает объект равным скаляру', () => {
            expect(scalarEquals({ a: 1 }, '[object Object]')).toBe(false);
        });
    });

    describe('matchesRow', () => {
        it('сравнивает скалярные поля и пропускает undefined', () => {
            const row = { userId: 42, platform: 'telegram' };
            expect(matchesRow(row, { userId: '42' })).toBe(true);
            expect(matchesRow(row, { platform: 'vk' })).toBe(false);
            expect(matchesRow(row, { platform: undefined })).toBe(true);
            expect(matchesRow(row, null)).toBe(true);
        });

        it('поддерживает операторы сравнения', () => {
            const row = { age: 21, name: 'Анна', city: null };
            expect(matchesRow(row, { age: { $gt: 18 } })).toBe(true);
            expect(matchesRow(row, { age: { $gte: 21 } })).toBe(true);
            expect(matchesRow(row, { age: { $lt: 21 } })).toBe(false);
            expect(matchesRow(row, { age: { $lte: 21 } })).toBe(true);
            expect(matchesRow(row, { age: { $ne: 21 } })).toBe(false);
            expect(matchesRow(row, { name: { $in: ['Анна', 'Иван'] } })).toBe(true);
            expect(matchesRow(row, { name: { $nin: ['Анна'] } })).toBe(false);
            expect(matchesRow(row, { city: null })).toBe(true);
            expect(matchesRow(row, { city: { $ne: null } })).toBe(false);
            expect(matchesRow({}, { city: { $ne: null } })).toBe(false);
        });

        it('сравнивает ISO-строки как даты по порядку', () => {
            const row = { at: '2026-12-11T10:00:00.000Z' };
            const later = { at: { $gt: '2026-12-11T09:00:00.000Z' } };
            expect(matchesRow(row, later)).toBe(true);
        });

        it('отклоняет неизвестный оператор', () => {
            expect(() => matchesRow({}, { age: { $where: 'x' } })).toThrow(QueryValidationError);
        });

        it('отклоняет массив и объект без операторов', () => {
            expect(() => matchesRow({}, { age: [1, 2] })).toThrow(QueryValidationError);
            expect(() => matchesRow({}, { age: { min: 1 } })).toThrow(QueryValidationError);
            expect(() => matchesRow({}, { age: {} })).toThrow(QueryValidationError);
        });

        it('отклоняет ключи прототипа', () => {
            const prototypeKey = JSON.parse('{"__proto__":"x"}') as Record<string, unknown>;
            expect(() => matchesRow({}, prototypeKey)).toThrow(QueryValidationError);
            expect(() => matchesRow({}, { constructor: 'x' })).toThrow(QueryValidationError);
        });

        it('требует массив у $in', () => {
            expect(() => matchesRow({ age: 1 }, { age: { $in: '1' } })).toThrow(
                QueryValidationError,
            );
        });

        it('отклоняет оператор без значения', () => {
            expect(() => matchesRow({ age: 1 }, { age: { $gt: undefined } })).toThrow(
                QueryValidationError,
            );
        });

        it('публикует поддерживаемые операторы', () => {
            expect(SUPPORTED_OPERATORS).toEqual(
                expect.arrayContaining(['$gt', '$gte', '$lt', '$lte', '$ne', '$in']),
            );
        });
    });

    describe('indexes', () => {
        const prefixes = [['platform'], ['platform', 'path']];

        it('выбирает самый длинный индекс по равенствам', () => {
            expect(findIndexPrefix(prefixes, { platform: 'tg' })).toEqual({
                fields: ['platform'],
                values: ['tg'],
            });
            expect(findIndexPrefix(prefixes, { path: '/a', platform: 'tg' })).toEqual({
                fields: ['platform', 'path'],
                values: ['tg', '/a'],
            });
        });

        it('не использует индекс для оператора или массива', () => {
            expect(findIndexPrefix(prefixes, { platform: { $ne: 'tg' } })).toBeNull();
            expect(findIndexPrefix(prefixes, { platform: ['tg'] })).toBeNull();
            expect(findIndexPrefix(prefixes, null)).toBeNull();
        });

        it('строит ключи всех префиксов строки', () => {
            const keys = collectIndexKeys(prefixes, { platform: 'tg', path: '/a' });
            expect(keys).toHaveLength(2);
            expect(keys[0]).toBe(indexKeyHash(['platform'], ['tg']));
            expect(keys[1]).toBe(indexKeyHash(['platform', 'path'], ['tg', '/a']));
        });

        it('пропускает префикс, если поля нет в строке', () => {
            expect(collectIndexKeys(prefixes, { platform: 'tg' })).toEqual([
                indexKeyHash(['platform'], ['tg']),
            ]);
        });

        it('считает число и строку одним значением, а null — отдельным', () => {
            expect(collectIndexKeys([['id']], { id: 42 })).toEqual(
                collectIndexKeys([['id']], { id: '42' }),
            );
            expect(collectIndexKeys([['id']], { id: null })).not.toEqual(
                collectIndexKeys([['id']], { id: 'null' }),
            );
        });

        it('приводит значения индекса к строкам', () => {
            expect(indexValue(42)).toBe('42');
            expect(indexValue(null)).toBeNull();
            expect(indexValue(undefined)).toBeUndefined();
            expect(indexValue(Number.NaN)).toBeUndefined();
            expect(indexValue({ a: 1 })).toBeUndefined();
        });
    });

    describe('ключи', () => {
        it('приводит скаляры к строке и отклоняет пустой ключ', () => {
            expect(keyValueToString(42)).toBe('42');
            expect(keyValueToString(true)).toBe('true');
            expect(keyValueToString('')).toBeNull();
            expect(keyValueToString(null)).toBeNull();
            expect(keyValueToString({})).toBeNull();
            expect(keyValueToString(Number.NaN)).toBeNull();
        });

        it('резервирует поля прототипа и внутренний префикс', () => {
            expect(isReservedField('__proto__')).toBe(true);
            expect(isReservedField('__idx')).toBe(true);
            expect(isReservedField('constructor')).toBe(true);
            expect(isReservedField('data')).toBe(false);
        });
    });

    describe('TTL', () => {
        it('разбирает Date, ISO-строку и epoch-миллисекунды', () => {
            expect(parseTimestamp(new Date(1000))).toBe(1000);
            expect(parseTimestamp('1970-01-01T00:00:01.000Z')).toBe(1000);
            expect(parseTimestamp('1000')).toBe(1000);
            expect(parseTimestamp('1000.9')).toBe(1000);
            expect(parseTimestamp('')).toBeNull();
            expect(parseTimestamp('not a date')).toBeNull();
            expect(parseTimestamp(null)).toBeNull();
        });

        it('добавляет задержку правила к значению поля', () => {
            const row = { expiresAt: '2026-12-11T10:00:00.000Z' };
            expect(ttlExpireAt({ field: 'expiresAt', seconds: 60 }, row)).toBe(
                Date.parse('2026-12-11T10:01:00.000Z'),
            );
            expect(ttlExpireAt({ field: 'missing', seconds: 60 }, row)).toBeNull();
        });
    });
});
