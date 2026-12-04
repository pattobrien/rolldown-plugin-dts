import type * as self from './lib'

export * from 'stub-lib'
export function foo(): self.LibType {
  return { foo: '' }
}
