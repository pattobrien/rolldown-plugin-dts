import type * as lib from './lib'
import type { LibType } from './lib'

export function bar(): lib.LibType {
  return { foo: '' }
}
export function baz(): LibType {
  return { foo: '' }
}
export type { LibType as Renamed } from './lib'
