export * from './nodes.js';
export * from './workflows.js';

/** The committed export of a workflow: stable key order, two-space indent, trailing newline. */
export const serialize = (workflow: unknown): string => `${JSON.stringify(workflow, null, 2)}\n`;
