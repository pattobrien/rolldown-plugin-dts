import path from 'node:path'
import { b, walk } from 'yuku'
import { is } from 'yuku/utils'
import { filename_dts_to, RE_DTS } from '../filename.ts'
import { isInfer, nameOf, runtimeToTSEntityName } from './utils.ts'
import type { ChunkExportPlan } from './types.ts'
import type { RenderedChunk } from 'rolldown'
import type * as t from 'yuku'

/**
 * patch `.d.ts` suffix in import source to `.js`
 */
export function patchImportExport(
  node: t.ProgramStatement,
  exportPlan: ChunkExportPlan,
  cjsDefault: boolean,
): t.ProgramStatement | false | undefined {
  if (
    node.type === 'ExportNamedDeclaration' &&
    !node.declaration &&
    !node.source &&
    !node.specifiers.length &&
    !node.attributes?.length
  ) {
    return false
  }

  if (node.type === 'ImportDeclaration' && node.specifiers.length) {
    for (const specifier of node.specifiers) {
      if (isInfer(specifier.local)) {
        specifier.local.name = '__Infer'
      }
    }
  }

  if (
    !is.oneOf(node, [
      'ImportDeclaration',
      'ExportAllDeclaration',
      'ExportNamedDeclaration',
    ])
  ) {
    return
  }

  if (
    node.type === 'ExportAllDeclaration' &&
    node.source &&
    exportPlan.typeOnlyExportAllSources.has(node.source.value)
  ) {
    node.exportKind = 'type'
  }

  if (node.type === 'ExportNamedDeclaration' && exportPlan.typeOnlyNames.size) {
    for (const spec of node.specifiers) {
      const name = nameOf(spec.exported)
      if (exportPlan.typeOnlyNames.has(name)) {
        if (spec.type === 'ExportSpecifier') {
          spec.exportKind = 'type'
        } else {
          node.exportKind = 'type'
        }
      }
    }
    normalizeTypeOnlyExport(node)
  }

  if (node.source?.value && RE_DTS.test(node.source.value)) {
    node.source.value = filename_dts_to(node.source.value, 'js')
    return node
  }

  // eslint-disable-next-line unicorn/prefer-early-return
  if (
    cjsDefault &&
    exportPlan.allowExportAssignment &&
    node.type === 'ExportNamedDeclaration' &&
    !node.source &&
    node.specifiers.length === 1 &&
    node.specifiers[0].type === 'ExportSpecifier' &&
    nameOf(node.specifiers[0].exported) === 'default'
  ) {
    const defaultExport = node.specifiers[0]
    return b.TSExportAssignment({
      expression: defaultExport.local,
    })
  }
}

function normalizeTypeOnlyExport(node: t.ExportNamedDeclaration): void {
  if (node.declaration || !node.specifiers.length) return

  for (const specifier of node.specifiers) {
    if (
      specifier.type !== 'ExportSpecifier' ||
      specifier.exportKind !== 'type'
    ) {
      return
    }
  }

  node.exportKind = 'type'
  for (const specifier of node.specifiers) {
    if (specifier.type === 'ExportSpecifier') {
      specifier.exportKind = 'value'
    }
  }
}

/**
 * Declares the namespace of a module as the chunk that holds nothing but that
 * module, see `findModuleNamespaceExport`.
 *
 * The chunk drops the namespace object rolldown built for the module:
 *
 * ```js
 * var a_exports = __exportAll({ x: () => x }, 2)
 * __reExport(a_exports, import_lib)
 * export { a_exports, x }
 * ```
 *
 * and the chunks importing it import the chunk itself instead:
 *
 * ```js
 * import { a_exports } from './a.d.ts'
 * // to
 * import * as a_exports from './a.d.ts'
 * ```
 */
export function patchModuleNamespace(
  nodes: t.ProgramStatement[],
  chunk: RenderedChunk,
  chunks: Record<string, RenderedChunk>,
  findNamespaceExport: (chunk: RenderedChunk) => string | undefined,
): t.ProgramStatement[] {
  const patched = nodes.flatMap((node) => {
    if (node.type !== 'ImportDeclaration') return node

    const imported = chunks[importedFileName(node, chunk)]
    const namespaceExport = imported && findNamespaceExport(imported)
    if (!namespaceExport) return node

    const index = node.specifiers.findIndex(
      (specifier) =>
        specifier.type === 'ImportSpecifier' &&
        nameOf(specifier.imported) === namespaceExport,
    )
    if (index === -1) return node

    const [{ local }] = node.specifiers.splice(index, 1)
    const namespaceImport = b.ImportDeclaration({
      specifiers: [b.ImportNamespaceSpecifier({ local })],
      source: node.source,
    })
    return node.specifiers.length ? [namespaceImport, node] : namespaceImport
  })

  const namespaceExport = findNamespaceExport(chunk)
  if (!namespaceExport) return patched

  let namespace: string | undefined
  for (const node of patched) {
    if (node.type !== 'ExportNamedDeclaration' || node.source) continue

    const index = node.specifiers.findIndex(
      (specifier) => nameOf(specifier.exported) === namespaceExport,
    )
    if (index === -1) continue

    namespace = nameOf(node.specifiers[index].local)
    node.specifiers.splice(index, 1)
    break
  }
  if (!namespace) return patched

  // the bindings rolldown only imported to copy them into the namespace object
  const reExported = new Set<string>()
  const referenced = new Set<string>()
  const kept = patched.filter((node) => {
    const exportAll = getExportAllNamespace(node)
    if (exportAll && exportAll[0].name === namespace) return false

    const reExport = getReExport(node)
    if (reExport && reExport[0] === namespace) {
      reExported.add(reExport[1])
      return false
    }

    if (node.type !== 'ImportDeclaration') {
      walk(node, {
        enter(child) {
          if (child.type === 'Identifier') referenced.add(child.name)
        },
      })
    }
    return true
  })

  // A module that refers to its own namespace imports itself, which rolldown
  // leaves behind as `import "./a.d.ts"`. Without it, the namespace object
  // stays, for the module alone.
  const selfImport = kept.find(
    (node): node is t.ImportDeclaration =>
      node.type === 'ImportDeclaration' &&
      !node.specifiers.length &&
      importedFileName(node, chunk) === chunk.fileName,
  )
  if (referenced.has(namespace)) {
    if (!selfImport) return patched
    selfImport.specifiers.push(
      b.ImportNamespaceSpecifier({ local: b.Identifier({ name: namespace }) }),
    )
  }

  const isUnused = ({ local }: t.ImportDeclarationSpecifier) =>
    reExported.has(local.name) && !referenced.has(local.name)
  return kept.filter((node) => {
    if (node.type !== 'ImportDeclaration' || !node.specifiers.some(isUnused)) {
      return true
    }
    node.specifiers = node.specifiers.filter(
      (specifier) => !isUnused(specifier),
    )
    return node.specifiers.length > 0
  })
}

/** The file name of the chunk an import of a chunk refers to */
function importedFileName(
  node: t.ImportDeclaration,
  chunk: RenderedChunk,
): string {
  return path.posix.join(path.posix.dirname(chunk.fileName), node.source.value)
}

/**
 * Handle `__exportAll` call
 */
export function patchTsNamespace(
  nodes: t.ProgramStatement[],
): t.ProgramStatement[] {
  const removed = new Set<t.Node>()

  for (const [i, node] of nodes.entries()) {
    const result = getExportAllNamespace(node)
    if (!result) continue

    const [binding, exports] = result
    if (!exports.properties.length) continue

    const specifiers: t.ExportSpecifier[] = []
    const aliases: t.ExportNamedDeclaration[] = []
    for (const property of exports.properties) {
      if (property.type !== 'Property') continue

      const local = (property.value as t.ArrowFunctionExpression).body
      const exported = property.key as t.Identifier
      if (local.type === 'MemberExpression') {
        // A: () => b_exports.A
        // to
        // export import A = b_exports.A
        runtimeToTSEntityName(local)
        aliases.push(
          b.ExportNamedDeclaration({
            declaration: b.TSImportEqualsDeclaration({
              id: exported,
              moduleReference: local as t.Node as t.TSQualifiedName,
              importKind: 'value',
            }),
          }),
        )
      } else {
        specifiers.push(
          b.ExportSpecifier({ local: local as t.Identifier, exported }),
        )
      }
    }

    nodes[i] = b.TSModuleDeclaration({
      id: binding,
      body: b.TSModuleBlock({
        body: [
          ...aliases,
          ...(specifiers.length
            ? [b.ExportNamedDeclaration({ specifiers })]
            : []),
        ],
      }),
      kind: 'namespace',
      declare: true,
    })
  }

  return nodes.filter((node) => !removed.has(node))
}

function getExportAllNamespace(
  node: t.ProgramStatement,
): false | [t.Identifier, t.ObjectExpression] {
  if (
    node.type !== 'VariableDeclaration' ||
    node.declarations.length !== 1 ||
    node.declarations[0].id.type !== 'Identifier' ||
    node.declarations[0].init?.type !== 'CallExpression' ||
    node.declarations[0].init.callee.type !== 'Identifier' ||
    node.declarations[0].init.callee.name !== '__exportAll' ||
    // rolldown >= 1.3 passes a flags argument for modules with an external `export *`
    node.declarations[0].init.arguments.length < 1 ||
    node.declarations[0].init.arguments[0].type !== 'ObjectExpression'
  ) {
    return false
  }

  const source = node.declarations[0].id

  const exports = node.declarations[0].init.arguments[0]
  return [source, exports] as const
}

function getReExport(node: t.ProgramStatement): false | [string, string] {
  if (
    node.type !== 'ExpressionStatement' ||
    node.expression.type !== 'CallExpression' ||
    !is.Identifier(node.expression.callee) ||
    node.expression.callee.name !== '__reExport'
  ) {
    return false
  }

  const [target, source] = node.expression.arguments
  if (!is.Identifier(target) || !is.Identifier(source)) return false
  return [target.name, source.name]
}

/**
 * Handle `__reExport` call
 */
export function patchReExport(
  nodes: t.ProgramStatement[],
): t.ProgramStatement[] {
  const exportsNames = new Map<string, string>()

  for (const [i, node] of nodes.entries()) {
    if (
      node.type === 'ImportDeclaration' &&
      node.specifiers.length === 1 &&
      (node.specifiers[0].type === 'ImportSpecifier' ||
        node.specifiers[0].type === 'ImportNamespaceSpecifier') &&
      node.specifiers[0].local.type === 'Identifier' &&
      node.specifiers[0].local.name.endsWith('_exports')
    ) {
      // record: import { t as a_exports } from "..."
      // record: import * as a_exports from "..."
      exportsNames.set(
        node.specifiers[0].local.name,
        node.specifiers[0].local.name,
      )
    } else if (
      node.type === 'ExpressionStatement' &&
      node.expression.type === 'CallExpression' &&
      is.Identifier(node.expression.callee) &&
      node.expression.callee.name === '__reExport'
    ) {
      // record: __reExport(a_exports, import_lib)

      const args = node.expression.arguments
      exportsNames.set(
        (args[0] as t.Identifier).name,
        (args[1] as t.Identifier).name,
      )
    } else if (
      node.type === 'VariableDeclaration' &&
      node.declarations.length === 1 &&
      node.declarations[0].init?.type === 'MemberExpression' &&
      node.declarations[0].init.object.type === 'Identifier' &&
      exportsNames.has(node.declarations[0].init.object.name)
    ) {
      // var B = a_exports.A
      // to
      // type B = [mapping].A
      // TODO how to support value import? currently only type import is supported

      nodes[i] = b.TSTypeAliasDeclaration({
        id: b.Identifier({
          name: (node.declarations[0].id as t.Identifier).name,
        }),
        typeAnnotation: b.TSTypeReference({
          typeName: b.TSQualifiedName({
            left: b.Identifier({
              name: exportsNames.get(node.declarations[0].init.object.name)!,
            }),
            right: b.Identifier({
              name: (node.declarations[0].init.property as t.Identifier).name,
            }),
          }),
        }),
      })
    } else if (
      node.type === 'ExportNamedDeclaration' &&
      node.specifiers.length === 1 &&
      node.specifiers[0].type === 'ExportSpecifier' &&
      node.specifiers[0].local.type === 'Identifier' &&
      exportsNames.has(node.specifiers[0].local.name)
    ) {
      // export { a_exports as t }
      // to
      // export { [mapping] as t }
      node.specifiers[0].local.name = exportsNames.get(
        node.specifiers[0].local.name,
      )!
    }
  }

  return nodes
}

// fix:
// - import type { ... } from '...'
// - import { type ... } from '...'
// - export type { ... }
// - export { type ... }
// - export type * as x '...'
// - import Foo = require("./bar")
// - export = Foo
// - export default x
export function rewriteImportExport(
  node: t.Node,
  set: (node: t.ProgramStatement) => void,
  appendStmts: t.ProgramStatement[],
): node is
  t.ImportDeclaration | t.ExportAllDeclaration | t.TSImportEqualsDeclaration {
  if (
    node.type === 'ImportDeclaration' ||
    (node.type === 'ExportNamedDeclaration' && !node.declaration)
  ) {
    for (const specifier of node.specifiers) {
      if (specifier.type === 'ImportSpecifier') {
        specifier.importKind = 'value'
      } else if (specifier.type === 'ExportSpecifier') {
        specifier.exportKind = 'value'
      }
    }

    if (node.type === 'ImportDeclaration') {
      node.importKind = 'value'
    } else if (node.type === 'ExportNamedDeclaration') {
      node.exportKind = 'value'
    }

    return true
  } else if (node.type === 'ExportAllDeclaration') {
    node.exportKind = 'value'
    return true
  } else if (
    node.type === 'TSImportEqualsDeclaration' ||
    (node.type === 'ExportNamedDeclaration' &&
      node.declaration?.type === 'TSImportEqualsDeclaration')
  ) {
    const decl =
      node.type === 'ExportNamedDeclaration'
        ? (node.declaration as t.TSImportEqualsDeclaration)
        : node

    if (decl.moduleReference.type === 'TSExternalModuleReference') {
      set(
        b.ImportDeclaration({
          specifiers: [b.ImportNamespaceSpecifier({ local: decl.id })],
          source: decl.moduleReference.expression,
        }),
      )
      if (node.type === 'ExportNamedDeclaration') {
        appendStmts.push(
          b.ExportNamedDeclaration({
            specifiers: [
              b.ExportSpecifier({ local: decl.id, exported: decl.id }),
            ],
          }),
        )
      }
      return true
    }
  } else if (
    node.type === 'TSExportAssignment' &&
    node.expression.type === 'Identifier'
  ) {
    set(
      b.ExportNamedDeclaration({
        specifiers: [
          b.ExportSpecifier({
            local: node.expression,
            exported: b.Identifier({ name: 'default' }),
          }),
        ],
      }),
    )
    return true
  } else if (
    node.type === 'ExportDefaultDeclaration' &&
    node.declaration.type === 'Identifier'
  ) {
    set(
      b.ExportNamedDeclaration({
        specifiers: [
          b.ExportSpecifier({
            local: node.declaration,
            exported: b.Identifier({ name: 'default' }),
          }),
        ],
      }),
    )
    return true
  }

  return false
}
