declare module 'node:crypto' {
  export function createHash(algorithm: string): {
    update(data: string, encoding?: string): { digest(): Uint8Array };
  };
  export function createCipheriv(
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array
  ): {
    update(data: string, encoding?: string): Uint8Array;
    final(): Uint8Array;
  };
}
