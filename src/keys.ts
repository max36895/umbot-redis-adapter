import { createHash } from 'node:crypto';

/**
 * Имена ключей Redis, которые использует одна таблица.
 */
export interface ITableKeys {
    /** Множество ключей всех строк таблицы */
    rows: string;
    /** Сортированное множество моментов истечения TTL-строк */
    expires: string;
    /** Ключ с описанием индексов таблицы (переживает перезапуск) */
    schema: string;
    /**
     * Ключ строки по хешу её составного ключа.
     * @param hash Хеш ключевых полей
     */
    row(hash: string): string;
    /**
     * Ключ множества вторичного индекса.
     * @param hash Хеш набора полей и их значений
     */
    index(hash: string): string;
}

/**
 * Приводит значение ключевого поля к строке.
 *
 * Число `42` и строка `'42'` дают одно значение — так же, как `FileAdapter`,
 * который склеивает ключ из строк. Пустая строка ключом не считается.
 *
 * @param value Значение поля
 * @returns Строка или null, если значение не может быть ключом
 */
export function keyValueToString(value: unknown): string | null {
    if (typeof value === 'string') {
        return value === '' ? null : value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : null;
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') {
        return String(value);
    }
    return null;
}

/**
 * Строит имена ключей таблицы.
 *
 * Фигурные скобки вокруг имени таблицы — хеш-тег Redis Cluster: строка,
 * множество строк и все индексы одной таблицы попадают в один слот, поэтому
 * `WATCH`/`MULTI` с ними работают и в кластере.
 *
 * @param prefix Префикс ключей приложения (например, `umbot`)
 * @param tableName Имя таблицы модели
 * @returns Имена ключей таблицы
 */
export function buildTableKeys(prefix: string, tableName: string): ITableKeys {
    const base = `${encodeURIComponent(prefix)}:{${encodeURIComponent(tableName)}}`;
    return {
        rows: `${base}:rows`,
        expires: `${base}:expires`,
        schema: `${base}:schema`,
        row: (hash) => `${base}:row:${hash}`,
        index: (hash) => `${base}:ix:${hash}`,
    };
}

/**
 * Хеш строки по составному ключу.
 * @param keyFields Поля ключа в порядке `primaryKeyName`, затем `uniqueKeys`
 * @param values Значения полей (уже приведённые к строке)
 * @returns SHA-256 в hex
 */
export function rowKeyHash(keyFields: readonly string[], values: readonly string[]): string {
    return createHash('sha256')
        .update(JSON.stringify([keyFields, values]))
        .digest('hex');
}

/**
 * Хеш набора индекса: поля и их значения.
 *
 * Скалярные значения приводятся к строке (число `42` и строка `'42'` — одно
 * значение), `null` остаётся отдельным значением и не совпадает со строкой
 * `'null'`.
 *
 * @param fields Поля индекса (префикс объявленного индекса)
 * @param values Значения этих полей
 * @returns SHA-256 в hex
 */
export function indexKeyHash(
    fields: readonly string[],
    values: readonly (string | null)[],
): string {
    return createHash('sha256')
        .update(JSON.stringify([fields, values]))
        .digest('hex');
}
