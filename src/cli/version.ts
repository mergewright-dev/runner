import packageJson from '../../package.json' with { type: 'json' };

export const version: string = packageJson.version;

/** The Node range the package supports, from `engines.node`. */
export const nodeRequirement: string = packageJson.engines.node;
