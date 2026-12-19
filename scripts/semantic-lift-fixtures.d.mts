/** Tuple contracts for the immutable, synthetic offline probes in semantic-lift-fixtures.mjs. */
export const notes: readonly (readonly [id:string, text:string, rewrite:string, bilingual:string, absent:string])[];
export const documents: readonly (readonly [filename:string, markdown:string])[];
export const questions: readonly (readonly [group:string, query:string, expected:string|null])[];
