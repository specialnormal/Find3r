import { relative, sep } from "node:path"

import { definePlugin, defineRule, type ESTree } from "@oxlint/plugins"

import {
  Describe,
  DirectionProblem,
  GlobalProblem,
  Marker,
  PackageProblem,
  PathProblem,
  PlacementProblem,
  Resolve
} from "./policy.ts"

const locate = (context: { readonly cwd: string; readonly filename: string }) =>
  Describe(relative(context.cwd, context.filename).split(sep).join("/"))

/** Visits every place a module specifier can be written, including lazy and type-only imports. */
const onSpecifier = (visit: (node: ESTree.Node, specifier: string | undefined) => void) => {
  const read = (node: ESTree.Node | null | undefined) => {
    if (node) visit(node, node.type === "Literal" && typeof node.value === "string" ? node.value : undefined)
  }
  return {
    ImportDeclaration: (node: ESTree.ImportDeclaration) => read(node.source),
    ExportNamedDeclaration: (node: ESTree.ExportNamedDeclaration) => read(node.source),
    ExportAllDeclaration: (node: ESTree.ExportAllDeclaration) => read(node.source),
    ImportExpression: (node: ESTree.ImportExpression) => read(node.source),
    TSImportType: (node: ESTree.TSImportType) => read(node.source)
  }
}

const placement = defineRule({
  create(context) {
    return {
      Program(node) {
        const message = PlacementProblem(locate(context))
        if (message !== undefined) context.report({ node, message })
      }
    }
  }
})

const direction = defineRule({
  create(context) {
    const from = locate(context)
    return onSpecifier((node, specifier) => {
      if (specifier === undefined) return context.report({ node, message: "Write the import path as a plain string." })
      const target = Resolve(from, specifier)
      const message = PathProblem(specifier) ?? (target && DirectionProblem(from, target))
      if (message !== undefined) context.report({ node, message })
    })
  }
})

const runtime = defineRule({
  create(context) {
    const from = locate(context)
    return {
      ...onSpecifier((node, specifier = "") => {
        const target = Resolve(from, specifier)
        const message =
          target === undefined
            ? PackageProblem(from, specifier)
            : target.marker === Marker.BUN && (from.marker !== Marker.BUN || from.test) && !from.tooling
              ? "Only another .bun module may import a .bun module."
              : undefined
        if (message !== undefined) context.report({ node, message })
      }),
      "Program:exit"() {
        const { globalScope } = context.sourceCode.scopeManager
        if (!globalScope) return
        // Known globals resolve in the global scope; unknown ones stay unresolved in `through`.
        const known = globalScope.variables.filter(({ defs }) => defs.length === 0).flatMap((item) => item.references)
        for (const { identifier } of new Set([...known, ...globalScope.through])) {
          const message = GlobalProblem(from, identifier.name)
          if (message !== undefined) context.report({ node: identifier, message })
        }
      }
    }
  }
})

const noBarrel = defineRule({
  create(context) {
    const message = "Import from the defining module instead of re-exporting."
    const isImported = (node: ESTree.Node) =>
      node.type === "Identifier" &&
      context.sourceCode.scopeManager.scopes.some((scope) =>
        scope.set.get(node.name)?.defs.some(({ type }) => type === "ImportBinding")
      )
    return {
      ExportAllDeclaration: (node) => context.report({ node, message }),
      ExportNamedDeclaration(node) {
        if (node.source || node.specifiers.some(({ local }) => isImported(local))) context.report({ node, message })
      },
      ExportDefaultDeclaration(node) {
        if (isImported(node.declaration)) context.report({ node, message })
      }
    }
  }
})

const testLayer = defineRule({
  create(context) {
    const from = locate(context)
    if (!from.test && from.marker !== Marker.SUITE) return {}
    return {
      MemberExpression(node) {
        if (node.object.type !== "Identifier" || node.property.type !== "Identifier") return
        const path = `${node.object.name}.${node.property.name}`
        if (path === "it.live") context.report({ node, message: "Use it.effect with TestClock and memory layers." })
        if (path === "vi.mock") context.report({ node, message: "Provide a memory layer instead of mocking a module." })
      }
    }
  }
})

export const Rule = { placement, direction, runtime, "no-barrel": noBarrel, "test-layer": testLayer } as const

export default definePlugin({ meta: { name: "project" }, rules: Rule })
