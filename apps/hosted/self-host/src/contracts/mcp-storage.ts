import { Context } from "effect";
import type { McpMetadataStorage } from "@executor-js/mcp";

export class SelfHostMcpStorage extends Context.Service<SelfHostMcpStorage, McpMetadataStorage>()(
  "self-host/McpStorage",
) {}
