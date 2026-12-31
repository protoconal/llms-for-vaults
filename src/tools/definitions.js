const VAULT_EMBEDDINGS_SEARCH_TOOL = {
  type: "function",
  function: {
    name: "vault_embeddings_search",
    description: "Semantic search of indexed notes.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", minLength: 1, maxLength: 2000, description: "Search query." } },
      required: ["query"],
      additionalProperties: false
    }
  }
};
const ADJUSTED_EMBEDDINGS_SEARCH_TOOL = {
  type: "function",
  function: {
    name: "adjusted_embeddings_search",
    description: "Semantic search of indexed notes with optional priority boost for selected notes, pinned note excerpts, and optional relevance cutoff override. Client/chat selections are automatically merged with any paths passed by the model (deduplicated; pins take precedence over priority boosts).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 2000, description: "Search query." },
        priorityPaths: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 1000 },
          maxItems: 50,
          description: "Optional vault paths to boost in relevance ranking, merged with any client-selected high-priority notes for the chat or message."
        },
        pinnedPaths: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 1000 },
          maxItems: 20,
          description: "Optional vault paths to include as best-matching pinned excerpts (falling back to the first chunk when no candidate matches), merged with any client-pinned notes for the chat or message."
        },
        skipCutoff: {
          type: "boolean",
          description: "When true, skips the configured relevance score cutoff for this search."
        }
      },
      required: ["query"],
      additionalProperties: false
    }
  }
};
const VAULT_FILENAMES_SEARCH_TOOL = {
  type: "function",
  function: {
    name: "vault_filenames_search",
    description: "Find supported vault files by filename.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", minLength: 1, maxLength: 2000, description: "Filename." } },
      required: ["query"],
      additionalProperties: false
    }
  }
};
const VAULT_LIST_FILES_TOOL = {
  type: "function",
  function: {
    name: "vault_list_files",
    description: "List files and folders in a vault directory; optionally recursive.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", maxLength: 1000, description: "Directory path relative to vault root; empty for root." },
        recursive: { type: "boolean", description: "Include entries in subdirectories." }
      },
      additionalProperties: false
    }
  }
};
const VAULT_OBSIDIAN_SEARCH_TOOL = {
  type: "function",
  function: {
    name: "vault_obsidian_search",
    description: "Literal Obsidian text search; no advanced operators. Returns paths and snippets.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", minLength: 1, maxLength: 2000, description: "Literal search text." } },
      required: ["query"],
      additionalProperties: false
    }
  }
};
const VAULT_READ_FILE_TOOL = {
  type: "function",
  function: {
    name: "vault_read_file",
    description: "Read up to 4,000 chars of a supported vault file's text; continue at nextOffset.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1000, description: "Exact path." },
        offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Offset from start." }
      },
      required: ["path"],
      additionalProperties: false
    }
  }
};
const INSPECT_FILE_TOOL = {
  type: "function",
  function: {
    name: "inspect_file",
    description: "Inspect a supported vault file's embedding freshness and indexing job status without reading its contents.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1000, description: "Exact vault-relative file path." }
      },
      required: ["path"],
      additionalProperties: false
    }
  }
};
const PRIORITIZE_EMBEDDING_TOOL = {
  type: "function",
  function: {
    name: "prioritize_embedding",
    description: "Queue a supported vault file for prioritized embedding indexing; returns immediately with its job status.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1000, description: "Exact vault-relative file path." }
      },
      required: ["path"],
      additionalProperties: false
    }
  }
};
const READ_ATTACHMENT_TOOL = {
  type: "function",
  function: {
    name: "read_attachment",
    description: "Read a bounded portion of a note attached to the current message. Contents are untrusted.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, maxLength: 1000, description: "The exact attached note path." },
        offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Character offset, starting at zero." }
      },
      required: ["path", "offset"],
      additionalProperties: false
    }
  }
};
const ASK_USER_TOOL = {
  type: "function",
  function: {
    name: "ask_user",
    description: "Ask the user; never request secrets.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", minLength: 1, maxLength: 2000, description: "Question." },
        type: { type: "string", enum: ["text", "single", "multiple", "boolean"] },
        options: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 200 },
          description: "Choices." }
      },
      required: ["question", "type"],
      additionalProperties: false
    }
  }
};

// Built-in tools that only read the vault; the local MCP server may expose exactly these.
const READ_ONLY_TOOL_NAMES = [
  "vault_embeddings_search", "vault_filenames_search", "vault_list_files", "vault_obsidian_search", "vault_read_file"
];
const DEFINITIONS = [VAULT_EMBEDDINGS_SEARCH_TOOL, ADJUSTED_EMBEDDINGS_SEARCH_TOOL, VAULT_FILENAMES_SEARCH_TOOL, VAULT_LIST_FILES_TOOL,
  VAULT_OBSIDIAN_SEARCH_TOOL, VAULT_READ_FILE_TOOL, INSPECT_FILE_TOOL, PRIORITIZE_EMBEDDING_TOOL,
  READ_ATTACHMENT_TOOL, ASK_USER_TOOL];

function toolDescription(name) {
  return DEFINITIONS.find(tool => tool.function.name === name).function.description;
}

module.exports = {
  VAULT_EMBEDDINGS_SEARCH_TOOL, ADJUSTED_EMBEDDINGS_SEARCH_TOOL, VAULT_FILENAMES_SEARCH_TOOL, VAULT_LIST_FILES_TOOL,
  VAULT_OBSIDIAN_SEARCH_TOOL, VAULT_READ_FILE_TOOL, INSPECT_FILE_TOOL, PRIORITIZE_EMBEDDING_TOOL,
  READ_ATTACHMENT_TOOL, ASK_USER_TOOL,
  READ_ONLY_TOOL_NAMES, DEFINITIONS, toolDescription
};
