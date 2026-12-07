// Shipped JSON Schemas for the pure product kernel, stored as static JSON data
// under ./schemas/ so contract definitions stay separated from executable logic.
import { readFileSync } from 'node:fs';
import { copyImmutableData } from '../immutable-data.mjs';

const loadSchema = rel =>
  copyImmutableData(JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')));

export const sagaSchema = loadSchema('./schemas/saga-ir-v1.schema.json');
export const executionSchema = loadSchema('./schemas/execution-ir-v1.schema.json');
