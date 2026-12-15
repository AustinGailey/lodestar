/**
 * Skills as real MCP tools: each one is registered on an in-process MCP server and called through
 * an MCP client, so a skill written here works behind any MCP host.
 *
 * `connectSkills` hands out the MCP client. Only the dispatcher may call it (dispatcher.ts): a
 * second holder of the client would be a path around governance.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SkillManifestSchema, type SkillManifest } from './manifest.ts';

export interface Skill {
  manifest: SkillManifest;
  /** The input fields, as a zod shape. Unknown fields are refused. */
  input: z.ZodRawShape;
  /** Runs the skill. Only ever called by the MCP server, with input that passed the schema. */
  run(input: Record<string, unknown>): string | Promise<string>;
}

export function defineSkill<Shape extends z.ZodRawShape>(
  manifest: SkillManifest,
  input: Shape,
  run: (input: z.infer<z.ZodObject<Shape>>) => string | Promise<string>,
): Skill {
  return {
    manifest: SkillManifestSchema.parse(manifest),
    input,
    run: (raw) => run(raw as z.infer<z.ZodObject<Shape>>),
  };
}

export interface SkillConnection {
  client: Client;
  close(): Promise<void>;
}

export async function connectSkills(skills: readonly Skill[], serverName = 'lodestar-skills'): Promise<SkillConnection> {
  const server = new McpServer({ name: serverName, version: '0.0.1' });
  for (const skill of skills) {
    server.registerTool(
      skill.manifest.name,
      { description: skill.manifest.description, inputSchema: z.object(skill.input).strict() },
      async (args) => ({ content: [{ type: 'text' as const, text: await skill.run(args as Record<string, unknown>) }] }),
    );
  }
  const client = new Client({ name: 'lodestar-runtime', version: '0.0.1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
