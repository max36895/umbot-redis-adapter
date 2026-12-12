import { indexKeyHash } from './keys';

/**
 * Операторы сравнения, которые адаптер понимает в условиях выборки.
 *
 * Минимальный набор для внешнего адаптера umbot: `$gt`, `$gte`, `$lt`, `$lte`,
 * `$ne`, `$in`. `$nin` добавлен как обратный к `$in`.
 */
export const SUPPORTED_OPERATORS = ['$gt', '$gte', '$lt', '$lte', '$ne', '$in', '$nin'] as const;

/**
 * Ошибка некорректного условия или записи.
 *
 * Адаптер не выпускает её наружу: `_select` превращает ошибку в
 * `{ status: false, error }`, а `_insert`/`_update`/`_remove` — в `false`.
 */
export class QueryValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'QueryValidationError';
    }
}

/**
 * Ключи прототипа и внутренний префикс адаптера: их нельзя записывать как поля.
 * @param field Имя поля
 * @returns true, если имя зарезервировано
 */
export function isReservedField(field: string): boolean {
    return (
        field.startsWith('__') ||
        field === '__proto__' ||
        field === 'constructor' ||
        field === 'prototype'
    );
}

/**
 * Проверяет имя поля условия.
 * @param field Имя поля
 * @throws QueryValidationError Если имя зарезервировано
 */
function assertConditionField(field: string): void {
    if (isReservedField(field)) {
        throw new QueryValidationError(`Поле "${field}" зарезервировано и не может быть условием.`);
    }
}

/**
 * Сравнивает скалярные значения с приведением числа и его строкового
 * представления к одному значению: `42` и `'42'` равны.
 *
 * Так же строит ключ `FileAdapter` (склейка строк), поэтому один и тот же
 * пользователь не распадается на две записи из-за типа идентификатора.
 *
 * @param left Значение из строки
 * @param right Значение из условия
 * @returns true, если значения совпадают
 */
export function scalarEquals(left: unknown, right: unknown): boolean {
    if (left === right) {
        return true;
    }
    if (left === null || left === undefined || right === null || right === undefined) {
        return false;
    }
    if (isScalar(left) && isScalar(right)) {
        return String(left) === String(right);
    }
    return false;
}

/**
 * Проверяет, что значение — скаляр, который можно сравнивать.
 * @param value Проверяемое значение
 */
function isScalar(value: unknown): value is string | number | boolean | bigint {
    return (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        typeof value === 'bigint'
    );
}

/**
 * Сравнивает значения для операторов порядка.
 *
 * Числа сравниваются численно, строки — лексикографически (для ISO-дат это
 * совпадает с хронологическим порядком), смешанные числовые значения — как
 * числа. `null` и `undefined` не упорядочиваются: условие не совпадает.
 *
 * @param left Значение из строки
 * @param right Значение из условия
 * @returns -1, 0, 1 или null, если значения несравнимы
 */
function compareOrdered(left: unknown, right: unknown): number | null {
    if (left === null || left === undefined || right === null || right === undefined) {
        return null;
    }
    if (typeof left === 'number' || typeof right === 'number') {
        return compareAsNumbers(left, right);
    }
    if (typeof left === 'boolean' && typeof right === 'boolean') {
        return compareSigns(Number(left), Number(right));
    }
    return compareText(String(left), String(right));
}

/**
 * Сравнивает конечные числа.
 * @param left Левое значение
 * @param right Правое значение
 * @returns -1, 0, 1 или null для нечисловых значений
 */
function compareSigns(left: number, right: number): number | null {
    if (!Number.isFinite(left) || !Number.isFinite(right)) {
        return null;
    }
    return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * Сравнивает значения как числа, если оба приводятся к числу.
 * @param left Левое значение
 * @param right Правое значение
 */
function compareAsNumbers(left: unknown, right: unknown): number | null {
    const leftText = String(left).trim();
    const rightText = String(right).trim();
    if (leftText === '' || rightText === '') {
        return compareText(leftText, rightText);
    }
    const byNumber = compareSigns(Number(leftText), Number(rightText));
    return byNumber !== null ? byNumber : compareText(leftText, rightText);
}

/**
 * Сравнивает строки лексикографически.
 * @param left Левая строка
 * @param right Правая строка
 */
function compareText(left: string, right: string): number {
    return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * Применяет один оператор к значению строки.
 * @param rowValue Значение из строки
 * @param operator Оператор
 * @param operand Значение оператора
 * @throws QueryValidationError Если оператор неизвестен или значение оператора некорректно
 */
function applyOperator(rowValue: unknown, operator: string, operand: unknown): boolean {
    switch (operator) {
        case '$gt': {
            const order = compareOrdered(rowValue, operand);
            return order !== null && order > 0;
        }
        case '$gte': {
            const order = compareOrdered(rowValue, operand);
            return order !== null && order >= 0;
        }
        case '$lt': {
            const order = compareOrdered(rowValue, operand);
            return order !== null && order < 0;
        }
        case '$lte': {
            const order = compareOrdered(rowValue, operand);
            return order !== null && order <= 0;
        }
        case '$ne':
            // null означает «поле заполнено»: отсутствующее поле условию не соответствует.
            return operand === null
                ? rowValue !== null && rowValue !== undefined
                : !scalarEquals(rowValue, operand);
        case '$in':
        case '$nin': {
            if (!Array.isArray(operand)) {
                throw new QueryValidationError(`Оператор "${operator}" ожидает массив значений.`);
            }
            const found = operand.some((item) => scalarEquals(rowValue, item));
            return operator === '$in' ? found : !found;
        }
        default:
            throw new QueryValidationError(
                `Неизвестный оператор "${operator}". Поддерживаются: ${SUPPORTED_OPERATORS.join(', ')}.`,
            );
    }
}

/**
 * Проверяет форму условия без его применения к строке.
 *
 * Нужна до перебора: пустая таблица не должна скрывать ошибку в запросе
 * (например, неизвестный оператор). `_select` тогда сразу вернёт `error`,
 * а не пустую выборку.
 *
 * @param where Условие выборки
 * @throws QueryValidationError Если условие некорректно
 */
export function validateWhere(where: Record<string, unknown> | null): void {
    if (!where) {
        return;
    }
    for (const field of Object.keys(where)) {
        assertConditionField(field);
        validateCondition(where[field]);
    }
}

/**
 * Проверяет форму одного условия.
 * @param condition Скаляр или объект операторов
 * @throws QueryValidationError Если условие некорректно
 */
function validateCondition(condition: unknown): void {
    if (condition === undefined || condition === null || typeof condition !== 'object') {
        return;
    }
    if (Array.isArray(condition)) {
        throw new QueryValidationError(
            'Массив в условии не поддерживается: используйте оператор $in.',
        );
    }
    const operators = condition as Record<string, unknown>;
    const names = Object.keys(operators);
    if (!names.length) {
        throw new QueryValidationError('Пустой объект в условии не задаёт сравнения.');
    }
    for (const name of names) {
        if (!name.startsWith('$')) {
            throw new QueryValidationError(
                `Условие для поля содержит ключ "${name}" без оператора. ` +
                    `Поддерживаются: ${SUPPORTED_OPERATORS.join(', ')}.`,
            );
        }
        if (!(SUPPORTED_OPERATORS as readonly string[]).includes(name)) {
            throw new QueryValidationError(
                `Неизвестный оператор "${name}". Поддерживаются: ${SUPPORTED_OPERATORS.join(', ')}.`,
            );
        }
        const operand = operators[name];
        if (operand === undefined) {
            throw new QueryValidationError(`Оператор "${name}" передан без значения.`);
        }
        if ((name === '$in' || name === '$nin') && !Array.isArray(operand)) {
            throw new QueryValidationError(`Оператор "${name}" ожидает массив значений.`);
        }
    }
}

/**
 * Проверяет, совпадает ли одна строка с условием.
 *
 * Скалярное значение — равенство (с приведением числа к строке), объект —
 * набор операторов `$gt`, `$in` и т.д. Поле со значением `undefined` условие
 * не ограничивает. Условие передаётся модели полностью: и составной ключ, и
 * дополнительные поля.
 *
 * @param row Строка таблицы
 * @param where Условие выборки; `null` совпадает с любой строкой
 * @returns true, если строка подходит
 * @throws QueryValidationError Если условие содержит неизвестный оператор
 *   или ключ прототипа
 */
export function matchesRow(
    row: Record<string, unknown>,
    where: Record<string, unknown> | null,
): boolean {
    if (!where) {
        return true;
    }
    for (const field of Object.keys(where)) {
        assertConditionField(field);
        const condition = where[field];
        if (condition === undefined) {
            continue;
        }
        if (!matchesField(row[field], condition)) {
            return false;
        }
    }
    return true;
}

/**
 * Проверяет одно поле строки против условия.
 * @param rowValue Значение из строки
 * @param condition Скаляр или объект операторов
 * @throws QueryValidationError Если условие некорректно
 */
function matchesField(rowValue: unknown, condition: unknown): boolean {
    if (condition === null) {
        return rowValue === null;
    }
    if (typeof condition !== 'object') {
        return scalarEquals(rowValue, condition);
    }
    validateCondition(condition);
    const operators = condition as Record<string, unknown>;
    for (const name of Object.keys(operators)) {
        if (!applyOperator(rowValue, name, operators[name])) {
            return false;
        }
    }
    return true;
}

/**
 * Приводит значение поля к виду, в котором оно хранится в индексе.
 *
 * @param value Значение поля строки или условия
 * @returns Строка, `null` для значения null, `undefined` — если значение
 *   нельзя положить в индекс (объект, массив, NaN)
 */
export function indexValue(value: unknown): string | null | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (value === null) {
        return null;
    }
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : undefined;
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') {
        return String(value);
    }
    return undefined;
}

/**
 * Считает ключи всех вторичных индексов для строки.
 *
 * Индекс объявлен набором полей; хранятся все его префиксы, поэтому запрос по
 * левой части составного индекса тоже находит строки.
 *
 * @param prefixes Префиксы индексов таблицы
 * @param row Строка таблицы
 * @returns Ключи множеств индексов
 */
export function collectIndexKeys(
    prefixes: readonly (readonly string[])[],
    row: Record<string, unknown>,
): string[] {
    const keys: string[] = [];
    for (const prefix of prefixes) {
        const values: (string | null)[] = [];
        let complete = true;
        for (const field of prefix) {
            const value = indexValue(row[field]);
            if (value === undefined) {
                complete = false;
                break;
            }
            values.push(value);
        }
        if (complete) {
            keys.push(indexKeyHash(prefix, values));
        }
    }
    return keys;
}

/**
 * Выбирает самый длинный индекс, по которому можно сузить выборку.
 *
 * Индекс подходит, только если все его поля есть в условии как равенства:
 * объект с оператором (`$gt`) или массив индекс не обслуживает.
 *
 * @param prefixes Префиксы индексов таблицы
 * @param where Условие выборки
 * @returns Поля и значения выбранного индекса либо null
 */
export function findIndexPrefix(
    prefixes: readonly (readonly string[])[],
    where: Record<string, unknown> | null,
): { fields: readonly string[]; values: readonly (string | null)[] } | null {
    if (!where) {
        return null;
    }
    let best: { fields: readonly string[]; values: readonly (string | null)[] } | null = null;
    for (const prefix of prefixes) {
        const values: (string | null)[] = [];
        let usable = true;
        for (const field of prefix) {
            if (!Object.prototype.hasOwnProperty.call(where, field)) {
                usable = false;
                break;
            }
            const value = indexValue(where[field]);
            if (value === undefined) {
                usable = false;
                break;
            }
            values.push(value);
        }
        if (usable && (!best || prefix.length > best.fields.length)) {
            best = { fields: prefix, values };
        }
    }
    return best;
}

/**
 * Считает момент удаления строки по правилу TTL таблицы.
 *
 * @param ttl Правило: поле со временем и задержка после него
 * @param row Строка таблицы
 * @returns Момент удаления в миллисекундах Unix или null, если время не задано
 */
export function ttlExpireAt(
    ttl: { readonly field: string; readonly seconds: number },
    row: Record<string, unknown>,
): number | null {
    const time = parseTimestamp(row[ttl.field]);
    if (time === null) {
        return null;
    }
    const expireAt = time + ttl.seconds * 1000;
    return Number.isFinite(expireAt) ? expireAt : null;
}

/**
 * Разбирает время из значения поля.
 *
 * Понимает `Date`, ISO-строку и epoch-миллисекунды (числом или цифровой
 * строкой). Схема umbot описывает поле TTL как `Date`, ISO-строку или
 * epoch-миллисекунды.
 *
 * @param value Значение поля
 * @returns Миллисекунды Unix или null
 */
export function parseTimestamp(value: unknown): number | null {
    if (value instanceof Date) {
        const time = value.getTime();
        return Number.isFinite(time) ? time : null;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? Math.trunc(value) : null;
    }
    if (typeof value === 'string') {
        const text = value.trim();
        if (text === '') {
            return null;
        }
        if (isDecimalText(text)) {
            const time = Number(text);
            return Number.isFinite(time) ? Math.trunc(time) : null;
        }
        const time = Date.parse(text);
        return Number.isFinite(time) ? time : null;
    }
    return null;
}

/**
 * Проверяет, что строка состоит только из цифр, знака и точки.
 *
 * Так epoch-миллисекунды отличаются от ISO-даты без регулярного выражения:
 * шаблон с вложенными квантификаторами анализатор считает небезопасным.
 *
 * @param text Проверяемая строка
 */
function isDecimalText(text: string): boolean {
    for (const char of text) {
        if (char < '0' || char > '9') {
            if (char !== '-' && char !== '+' && char !== '.') {
                return false;
            }
        }
    }
    return true;
}
