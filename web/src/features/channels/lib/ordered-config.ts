// Object key order may change during transport. Array order is meaningful
// for scripts, prompts and worldbook rules and must remain intact.
export function orderedConfig(input: unknown): string {
  return JSON.stringify(input, (_key, value: unknown) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, record[key]])
      )
    }
    return value
  })
}
