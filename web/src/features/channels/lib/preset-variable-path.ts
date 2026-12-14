import { isSensitiveKey } from './param-override-simulator'
import { presetRecord as record } from './preset-script-preparation'

type Config = Record<string, unknown>

// Never interpret user-provided dots, slashes or array indices as paths.
export function variableId(
  script: Config | undefined,
  key: string,
  path: string[] = [],
  copy?: number | string
) {
  const owner =
    copy === undefined ? (script?.id ?? null) : [script?.id ?? null, copy]
  return JSON.stringify([owner, ...path, key])
}

export function variableLabel(path: string[], key?: string) {
  return (key === undefined ? path : [...path, key])
    .map((part) => (part.includes(' › ') ? JSON.stringify(part) : part))
    .join(' › ')
}

export function variableGroups(root: Config) {
  const groups: {
    path: string[]
    data: Config
    keys: string[]
    opaque: string[]
  }[] = []
  function visit(data: Config, path: string[]) {
    const keys: string[] = []
    const opaque: string[] = []
    const children: string[] = []
    for (const [key, value] of Object.entries(data)) {
      const normalized = key
        .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase()
      if (
        !key.trim() ||
        key.startsWith('_') ||
        isSensitiveKey(normalized) ||
        /^(?:constructor|prototype)$|(?:^|[_.-])(?:chars|characters|character_map|character_data|personas)$/.test(
          normalized
        ) ||
        Array.isArray(value) ||
        value === null
      ) {
        opaque.push(key)
      } else if (typeof value === 'object') {
        if (
          path.length >= 7 ||
          Object.keys(record(value)).some((k) => /\.(png|webp|jpe?g)$/i.test(k))
        ) {
          opaque.push(key)
        } else children.push(key)
      } else if (['string', 'boolean', 'number'].includes(typeof value)) {
        keys.push(key)
      }
    }
    if (keys.length || opaque.length) groups.push({ path, data, keys, opaque })
    for (const key of children) visit(record(data[key]), [...path, key])
  }
  visit(root, [])
  return groups
}

// Copy only the ancestors of the selected field. No creation, path coercion
// or inherited keys, even if the incoming script changed its data shape.
export function withVariable(
  root: Config,
  path: string[],
  key: string,
  value: unknown
): Config {
  const [head, ...rest] = path
  if (head === undefined) {
    if (!Object.hasOwn(root, key) || typeof root[key] !== typeof value) {
      throw new Error('Variable target changed')
    }
    return { ...root, [key]: value }
  }
  if (!Object.hasOwn(root, head)) throw new Error('Variable target changed')
  return { ...root, [head]: withVariable(record(root[head]), rest, key, value) }
}
