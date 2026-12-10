/**
 * Returns a normalized env value, or undefined when the value should be treated as missing.
 */
export const getOptionalEnv = (key: string): string | undefined => {
  const value = process.env[key];
  if (!value) {
    return undefined;
  }

  const normalized = value.trim();
  if (!normalized || normalized === 'undefined' || normalized === 'null') {
    return undefined;
  }

  return normalized;
};

/**
 * Returns the first finite numeric env value from the provided keys.
 *
 * Missing, empty, and non-numeric values are ignored.
 */
export const getOptionalNumberEnv = (keys: string | string[]): number | undefined => {
  const normalizedKeys = Array.isArray(keys) ? keys : [keys];

  for (const key of normalizedKeys) {
    const value = getOptionalEnv(key);
    if (value === undefined) {
      continue;
    }

    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return undefined;
};

/**
 * Returns the first finite numeric env value from the provided keys, or a default.
 */
export const getNumberEnv = (keys: string | string[], defaultValue: number): number => {
  return getOptionalNumberEnv(keys) ?? defaultValue;
};

/**
 * Read a positive whole-number environment variable.
 *
 * A value that is present but unusable throws rather than falling back: silently substituting a
 * default turns a deployment typo into a service that runs with settings nobody chose.
 *
 * @param {string} name Environment variable name.
 * @param {number} defaultValue Value used when the variable is not set.
 * @throws {Error} If the variable is set to anything other than a positive whole number.
 * @return {*}  {number}
 */
export const getPositiveWholeNumberEnv = (name: string, defaultValue: number): number => {
  const raw = getOptionalEnv(name);

  if (raw === undefined) {
    return defaultValue;
  }

  const value = Number(raw);

  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive whole number, received: ${raw}`);
  }

  return value;
};
