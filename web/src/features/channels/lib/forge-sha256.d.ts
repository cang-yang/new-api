declare module 'node-forge/lib/sha256' {
  import type { sha256 } from 'node-forge'
  const digest: typeof sha256
  export default digest
}
