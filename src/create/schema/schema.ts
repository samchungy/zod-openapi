import {
  type GlobalMeta,
  globalRegistry,
  object,
  registry,
  toJSONSchema,
} from 'zod/v4';
import type * as core from 'zod/v4/core';
import type { $ZodType } from 'zod/v4/core';

import type {
  CreateDocumentOptions,
  ZodOpenApiBaseMetadata,
  ZodOpenApiComponentsObject,
} from '../../index.js';
import { type OpenApiVersion, satisfiesVersion } from '../../openapi.js';
import type { OverrideParameters } from '../../zod.js';
import { type ComponentRegistry, createRegistry } from '../components.js';

import { override, validate } from './override.js';
import { renameComponents } from './rename.js';

import type { oas32 } from '@zod-openapi/openapi3-ts';

export interface SchemaResult {
  schema: oas32.SchemaObject | oas32.ReferenceObject;
  components: Record<string, oas32.SchemaObject>;
}

export type PreviousContext = {
  context?: OverrideParameters;
};

export const createSchema = (
  schema: core.$ZodType,
  ctx: {
    registry?: ComponentRegistry;
    io?: 'input' | 'output';
    opts?: CreateDocumentOptions;
    /**
     * The registry schemas to use for the schema components.
     */
    schemaComponents?: ZodOpenApiComponentsObject['schemas'];
    /**
     * The $ref path to use for a schema component. Defaults to `#/components/schemas/`
     */
    schemaRefPath?: string;
    openapiVersion?: OpenApiVersion;
  } = {},
) => {
  ctx.registry ??= createRegistry({
    schemas: ctx.schemaComponents,
  });
  ctx.opts ??= {};
  ctx.io ??= 'output';

  const registrySchemas = Object.fromEntries(
    ctx.registry.components.schemas[ctx.io],
  );
  const schemas = {
    zodOpenApiCreateSchema: { zodType: schema },
  };
  Object.assign(schemas, registrySchemas);

  const jsonSchemas = createSchemas(schemas, {
    registry: ctx.registry,
    io: ctx.io,
    opts: { ...ctx.opts, schemaRefPath: ctx.schemaRefPath },
    openapiVersion: ctx.openapiVersion,
  });

  return {
    schema: jsonSchemas.schemas.zodOpenApiCreateSchema,
    components: jsonSchemas.components,
  };
};

const zodOpenApiMetadataFields: Array<keyof ZodOpenApiBaseMetadata> = [
  'param',
  'header',
  'unusedIO',
  'override',
  'outputId',
] as const;

const deleteZodOpenApiMeta = (jsonSchema: core.JSONSchema.JSONSchema) => {
  zodOpenApiMetadataFields.forEach((field) => {
    delete jsonSchema[field];
  });
};

const deleteInvalidJsonSchemaFields = (
  jsonSchema: core.JSONSchema.JSONSchema,
) => {
  // Remove fields that are not valid in OpenAPI 3.1
  delete jsonSchema.$schema;
  delete jsonSchema.id;
  delete jsonSchema.$id;
};

const keepReferencedComponents = (
  components: Record<string, core.JSONSchema.JSONSchema>,
  roots: unknown[],
  refPath: string,
) => {
  const referenced = new Set<string>();
  const collectRefs = (value: unknown): void => {
    if (!value || typeof value !== 'object') {
      return;
    }
    if (
      '$ref' in value &&
      typeof value.$ref === 'string' &&
      value.$ref.startsWith(refPath)
    ) {
      referenced.add(value.$ref.slice(refPath.length));
    }
    Object.values(value).forEach(collectRefs);
  };

  roots.forEach(collectRefs);
  // Iterating the set also visits newly discovered dependencies once.
  for (const id of referenced) {
    collectRefs(components[id]);
  }
  for (const id of Object.keys(components)) {
    if (!referenced.has(id)) {
      delete components[id];
    }
  }
};

export const createSchemas = <
  T extends Record<string, { zodType: core.$ZodType }>,
>(
  schemas: T,
  ctx: {
    registry: ComponentRegistry;
    io: 'input' | 'output';
    opts: CreateDocumentOptions & {
      schemaRefPath?: string;
    };
    openapiVersion?: OpenApiVersion;
  },
): {
  schemas: Record<keyof T, oas32.SchemaObject | oas32.ReferenceObject>;
  components: Record<string, oas32.SchemaObject>;
  manual: Record<string, oas32.SchemaObject>;
} => {
  const refPath = ctx.opts.schemaRefPath ?? '#/components/schemas/';
  const entries: Record<string, $ZodType> = {};
  for (const [name, { zodType }] of Object.entries(schemas)) {
    entries[name] = zodType;
  }
  const zodRegistry = registry<GlobalMeta>();
  zodRegistry.add(object(entries), {
    id: 'zodOpenApiCreateSchema',
  });
  for (const [id, { zodType }] of ctx.registry.components.schemas.manual) {
    zodRegistry.add(zodType, { id });
  }

  const outputIds = new Map<string, string>();

  const defsName = satisfiesVersion(ctx.openapiVersion ?? '3.1.0', '3.1.0')
    ? '$defs'
    : ('definitions' as '$defs');

  const previousContext: PreviousContext = {};

  const jsonSchema = toJSONSchema(zodRegistry, {
    override(context) {
      const meta = globalRegistry.get(context.zodSchema);
      if (meta?.outputId && meta?.id) {
        // If the schema has an outputId, we need to replace it later
        outputIds.set(meta.id, meta.outputId);
      }

      if (context.jsonSchema.$ref) {
        return;
      }

      const enrichedContext = { ...context, io: ctx.io };

      override(enrichedContext);
      if (typeof ctx.opts.override === 'function') {
        ctx.opts.override(enrichedContext);
      }
      if (typeof meta?.override === 'function') {
        meta.override(enrichedContext);
        delete context.jsonSchema.override;
      }
      if (typeof meta?.override === 'object' && meta.override !== null) {
        Object.assign(context.jsonSchema, meta.override);
        delete context.jsonSchema.override;
      }

      deleteInvalidJsonSchemaFields(context.jsonSchema);
      deleteZodOpenApiMeta(context.jsonSchema);
      validate(enrichedContext, ctx.opts, previousContext);
    },
    io: ctx.io,
    unrepresentable: 'any',
    reused: ctx.opts.reused,
    cycles: ctx.opts.cycles,
    target: satisfiesVersion(ctx.openapiVersion ?? '3.1.0', '3.1.0')
      ? undefined
      : 'openapi-3.0',
    uri: (id) =>
      id === '__shared'
        ? `#ZOD_OPENAPI/${id}`
        : `#ZOD_OPENAPI/__shared#/${defsName}/${id}`,
  });

  const components = jsonSchema.schemas.__shared?.[defsName] ?? {};

  jsonSchema.schemas.__shared ??= {
    [defsName]: components,
  } as core.ZodStandardJSONSchemaPayload<unknown>;

  const dynamicComponents = new Map<string, string>();
  for (const [key, value] of Object.entries(components)) {
    deleteInvalidJsonSchemaFields(value);
    if (/^schema\d+$/.test(key)) {
      const newName = `__schema${ctx.registry.components.schemas.dynamicSchemaCount++}`;
      dynamicComponents.set(key, `"${refPath}${newName}"`);
      if (newName !== key) {
        components[newName] = value;
        delete components[key];
      }
    }
  }

  for (const [key] of ctx.registry.components.schemas.manual) {
    const manualComponent = jsonSchema.schemas[key];
    if (!manualComponent) {
      continue;
    }
    deleteInvalidJsonSchemaFields(manualComponent);
  }

  const manualUsed: Record<string, true> = {};
  const parsedJsonSchema = JSON.parse(
    JSON.stringify(jsonSchema).replace(
      /"#ZOD_OPENAPI\/__shared#\/(?:\$defs|definitions)\/([^"]+)"/g,
      (_, match: string) => {
        const dynamic = dynamicComponents.get(match);
        if (dynamic) {
          return dynamic;
        }
        const manualComponent =
          ctx.registry.components.schemas.manual.get(match);
        if (manualComponent) {
          manualUsed[match] = true;
        }
        return `"${refPath}${match}"`;
      },
    ),
  ) as typeof jsonSchema;

  const parsedComponents = parsedJsonSchema.schemas.__shared?.[defsName] ?? {};
  parsedJsonSchema.schemas.__shared ??= {
    [defsName]: parsedComponents,
  } as core.ZodStandardJSONSchemaPayload<unknown>;

  for (const [key] of ctx.registry.components.schemas.manual) {
    const manualComponent = parsedJsonSchema.schemas[key];
    if (!manualComponent) {
      continue;
    }

    if (manualUsed[key]) {
      if (parsedComponents[key]) {
        throw new Error(
          `Component "${key}" is already registered as a component in the registry`,
        );
      }
      parsedComponents[key] = manualComponent;
    }
  }

  // Zod walks every manual schema in both directions. An unused input
  // schema can therefore produce output definitions for its children.
  // Discard those before renaming, unless another output needs them.
  const manual = ctx.registry.components.schemas.manual;
  if (
    ctx.io === 'output' &&
    [...manual.values()].some(
      ({ zodType }) => globalRegistry.get(zodType)?.unusedIO === 'input',
    )
  ) {
    const roots = [parsedJsonSchema.schemas.zodOpenApiCreateSchema];
    for (const [id, { input, zodType }] of manual) {
      if (!input.used && globalRegistry.get(zodType)?.unusedIO !== 'input') {
        roots.push(parsedJsonSchema.schemas[id]);
      }
    }
    keepReferencedComponents(parsedComponents, roots, refPath);
  }

  const componentsToRename = renameComponents(
    parsedComponents,
    outputIds,
    ctx,
    refPath,
  );

  if (!componentsToRename.size) {
    const parsedSchemas =
      parsedJsonSchema.schemas.zodOpenApiCreateSchema?.properties;

    delete parsedJsonSchema.schemas.zodOpenApiCreateSchema;
    delete parsedJsonSchema.schemas.__shared;

    return {
      schemas: parsedSchemas as Record<
        keyof T,
        oas32.SchemaObject | oas32.ReferenceObject
      >,
      components: parsedComponents as Record<string, oas32.SchemaObject>,
      manual: parsedJsonSchema.schemas as Record<string, oas32.SchemaObject>,
    };
  }

  const renamedJsonSchema = JSON.parse(
    JSON.stringify(parsedJsonSchema).replace(
      new RegExp(`"${refPath}([^"]+)"`, 'g'),
      (_, match: string) => {
        const replacement = componentsToRename.get(match);
        if (replacement) {
          return `"${refPath}${replacement}"`;
        }

        return `"${refPath}${match}"`;
      },
    ),
  ) as typeof jsonSchema;

  const renamedSchemas =
    renamedJsonSchema.schemas.zodOpenApiCreateSchema?.properties;
  const renamedComponents =
    renamedJsonSchema.schemas.__shared?.[defsName] ?? {};
  delete renamedJsonSchema.schemas.zodOpenApiCreateSchema;
  delete renamedJsonSchema.schemas.__shared;

  return {
    schemas: renamedSchemas as Record<
      keyof T,
      oas32.SchemaObject | oas32.ReferenceObject
    >,
    components: renamedComponents as Record<string, oas32.SchemaObject>,
    manual: renamedJsonSchema.schemas as Record<string, oas32.SchemaObject>,
  };
};
