/**
 * MCP tool definitions — project file library tools.
 */

export const LIBRARY_TOOLS = [
  // ─── Project file library tools ──────────────────────────────────────
  {
    name: 'list_library_files',
    description:
      "Browse your project's file library. Returns file metadata (not content) so you can decide what to download. " +
      'Supports filtering by tags, file type (MIME prefix), and upload source.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Filter to files that have ALL specified tags (AND logic)',
        },
        fileType: {
          type: 'string',
          description: 'Filter by MIME type prefix (e.g., "image/", "text/", "application/json")',
        },
        source: {
          type: 'string',
          description: 'Filter by who uploaded the file',
          enum: ['user', 'agent'],
        },
        sortBy: {
          type: 'string',
          description: 'Sort field (default: createdAt)',
          enum: ['createdAt', 'filename', 'sizeBytes'],
        },
        directory: {
          type: 'string',
          description:
            'Filter to a specific directory path (e.g., "/marketing/brand/"). Default: "/" (root). Use "/" as prefix with recursive=true to list all files.',
        },
        recursive: {
          type: 'boolean',
          description:
            'If true, include files in subdirectories of the specified directory. Default: false.',
        },
        limit: {
          type: 'number',
          description: 'Max files to return (default: 50, max: 200)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'download_library_file',
    description:
      'Download a file from the project library into the workspace. The file is decrypted and placed in the configured library directory ' +
      '(default: .library/, configurable via LIBRARY_MCP_DOWNLOAD_DIR). Use list_library_files first to find the file ID.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        fileId: {
          type: 'string',
          description: 'The file ID to download (from list_library_files)',
        },
        targetPath: {
          type: 'string',
          description:
            'Custom path within the workspace to place the file (default: .library/<filename>)',
        },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'upload_to_library',
    description:
      'Upload a file from the workspace to the project library. The file is encrypted and stored permanently. ' +
      'Fails with FILE_EXISTS error if a file with the same filename already exists in the same directory — use replace_library_file to update it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        filePath: {
          type: 'string',
          description: 'Path to the file in the workspace to upload',
        },
        directory: {
          type: 'string',
          description:
            'Library directory to upload into (e.g., "/marketing/brand/"). Default: "/" (root). Directories are created implicitly.',
        },
        description: {
          type: 'string',
          description: 'Optional description of the file contents or purpose',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags to apply to the file (lowercase alphanumeric with hyphens)',
        },
      },
      required: ['filePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'display_from_library',
    description:
      'Surface an existing library file to the user as a rich document card in the chat. Use this to show the user a document ' +
      'that already exists in the library — for example, re-answering a question that a previously written explanation already covers. ' +
      'The card renders an inline preview (picture, video frame, PDF cover or clamped markdown) and opens full-screen on click. ' +
      'Does not require a workspace. Use list_library_files first to find the file ID.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        fileId: {
          type: 'string',
          description: 'The file ID to display (from list_library_files)',
        },
        caption: {
          type: 'string',
          description:
            'Optional short context shown with the card (e.g. "Section 3 covers your question about token refresh")',
        },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'replace_library_file',
    description:
      'Replace the content of an existing library file with a new version from the workspace. Requires the file ID (not filename). ' +
      'New tags are merged with existing tags. Original upload provenance is preserved.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        fileId: {
          type: 'string',
          description:
            'The file ID to replace (from list_library_files or upload_to_library FILE_EXISTS error)',
        },
        filePath: {
          type: 'string',
          description: 'Path to the new file in the workspace',
        },
        description: {
          type: 'string',
          description: 'Optional updated description',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional tags to merge with existing tags',
        },
      },
      required: ['fileId', 'filePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_library_file',
    description:
      "Update a library file's metadata without changing its content: move it to another directory, rename it, " +
      'set or clear its description, and add or remove tags, in one call. Requires the file ID. ' +
      'Fails if a file with the new name already exists in the destination directory. Use replace_library_file to change content.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        fileId: { type: 'string', description: 'The file ID to update (from list_library_files)' },
        directory: {
          type: 'string',
          description: 'New directory, e.g. "/archive/2026/". Directories are created implicitly.',
        },
        filename: { type: 'string', description: 'New filename' },
        description: {
          type: 'string',
          description: 'New description. An empty string clears it.',
        },
        addTags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags to add (lowercase alphanumeric with hyphens)',
        },
        removeTags: { type: 'array', items: { type: 'string' }, description: 'Tags to remove' },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_library_file',
    description:
      'Permanently delete one file from the project library. This cannot be undone. Requires the file ID.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        fileId: { type: 'string', description: 'The file ID to delete (from list_library_files)' },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_library_files',
    description:
      'Permanently delete many library files in one call. This cannot be undone. Select files either by explicit fileIds ' +
      'or by directory (recursive by default), optionally narrowed by createdBefore and source. ' +
      'Run with dryRun: true first: it returns exactly which files would be deleted, with count and bytes, and deletes nothing. ' +
      "Pass the dry run's fileIds back to delete exactly that set. Each call deletes at most a configured number of files " +
      '(maxFilesPerCall, default 500, oldest first); remainingCount says how many matching files are left for another call.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        fileIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'File IDs to delete. Use this or directory, not both.',
        },
        directory: {
          type: 'string',
          description:
            'Directory to delete from, e.g. "/pr-evidence/". Use this or fileIds, not both.',
        },
        recursive: {
          type: 'boolean',
          description: 'With directory: include subdirectories. Default: true.',
        },
        createdBefore: {
          type: 'string',
          description:
            'Only files created before this ISO 8601 timestamp, e.g. "2026-12-01T00:00:00Z"',
        },
        source: {
          type: 'string',
          description: 'Only files uploaded by this source',
          enum: ['user', 'agent'],
        },
        dryRun: {
          type: 'boolean',
          description: 'If true, report what would be deleted and delete nothing. Default: false.',
        },
        limit: {
          type: 'number',
          description: 'Delete at most this many files in this call (capped at maxFilesPerCall)',
        },
      },
      additionalProperties: false,
    },
  },
];
