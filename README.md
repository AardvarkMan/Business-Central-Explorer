# Aardvark Labs Business Central Explorer

![Aardvark Labs logo](resources/aardvark-labs-logo.jpg)

The branded icon assets are `resources/store-icon.png` (512 × 512) and
`resources/extension-list-icon.png` (128 × 128). VS Code's extension manifest
uses the 128 × 128 PNG as the extension icon.

Business Central Explorer is a Visual Studio Code extension for learning how a
Business Central AL extension is put together and how it connects to the
objects in its installed symbol packages. It indexes AL objects in the open
workspace and the `.app` files in each workspace folder's `.alpackages`
directory, then presents object definitions, inferred relationships, and
where-used references in interactive HTML views.

The tool is designed to make dependency and source exploration easier. Its
indexes are navigation aids—not a replacement for the AL compiler, symbol
download, or Business Central runtime.

## Contents

- [What you can explore](#what-you-can-explore)
- [How the analysis works](#how-the-analysis-works)
- [Installation and first run](#installation-and-first-run)
- [Understanding the results](#understanding-the-results)
- [Architecture](#architecture)
- [Development and testing](#development-and-testing)
- [Troubleshooting](#troubleshooting)
- [Contributing and licensing](#contributing-and-licensing)

## What you can explore

| View | What it helps you investigate |
| --- | --- |
| **Overview** | The extension version, analyzed workspaces and packages, dependency coverage, object counts, and diagnostics. |
| **Relationships** | Table `TableRelation` targets around a selected table. Edge labels show the source field; solid edges are unconditional and dotted edges indicate a conditional `if` clause. Filter related tables by name or ID. |
| **Galaxy View** | Objects grouped by extension. It starts with tables and table extensions and draws extension modification (`extends`) links—not data relationships. Enable other object types, search, zoom, and pan to navigate. |
| **Tables** | Search table and table-extension definitions by name or ID. Expand an object to inspect metadata and fields, then open where-used results for a table or field. |
| **Pages** | Inspect pages and page extensions, their source-table metadata, and controls grouped by layout area/group. |
| **Reports** | Review report and report-extension data sources, source tables, request filters, table links, sorting, request-page fields, and report properties. |
| **Integration Events** | Evaluate event contracts for implementation: filter by the type of the object that defines the event; inspect its documentation comment, declaration, parameters, and attribute flags; then review indexed call sites and subscribers. Events are identified by owning object plus name, so same-name events remain separate. |

Where-used results are opened from table and field definitions rather than a
standalone navigation item, keeping each reference search scoped to the object
being investigated.
| **Documentation** | Preview and export a portable Markdown reference with object definitions, package inventory, relationship narratives, field lineage, indexed event references, diagnostics, and analysis limitations. |

The Integration Events catalog displays 25 events per page. Use its filters
and **Previous events** / **Next events** controls to browse the full catalog.
Expand **Load call sites and subscribers** on an event to request its indexed
references; each expansion displays up to 500 references.

Object detail and where-used drill-downs include **Back** actions that restore
the previous rendered view, including its filters, diagram state, and scroll
position. **View Source** opens workspace files in an editor tab. When a
dependency package contains an included `.al` source file, it opens in a
read-only virtual `.al` editor document. Symbol-only package objects do not
have source code to open.

### Integration Event Timeline from the cursor

In an AL source editor, place the cursor inside a procedure or trigger, then
choose one of two independent actions from the editor context menu or Command
Palette:

- **Business Central Explorer: Generate Event Timeline** opens only the graphical
  timeline beside the source.
- **Business Central Explorer: Generate Event Documentation** opens only the
  Markdown event documentation, which can be saved normally.

Both actions trace from the selected source location. Generating the timeline
does not automatically create a Markdown document.

The diagram uses different colors for Integration Events, Business Events and
External Business Events. Select a node to inspect its
documentation, parameters and path labels. **Go to event call** opens the source
at the line that raises the selected event, including read-only source from
dependency packages. **Previous entries** / **Next
entries** browse 25 nodes at a time. Dotted connectors represent display order,
not guaranteed runtime execution order. **Coverage and ordering limitations**
is collapsed by default; expand it to read the coverage warnings.
Workspace AL files, BC Explorer dependency-source documents, and readable
AL/`.dal` virtual source editors are supported. Virtual source is matched to
the analyzed package; ambiguous package identities are reported. If focus is
in the explorer, the command uses the most recently selected open AL editor.

The trace starts at the selected line and column, follows the remaining
procedure and resolvable local or typed-object calls, and documents
`IntegrationEvent`, `BusinessEvent` and `ExternalBusinessEvent` publisher calls.
It is designed to help locate extension points within a complex process.
Stock calls such as `SetFilter`, `Validate` and `OnValidate` do not appear as
timeline nodes. Genuine unresolved custom calls remain in the coverage
warnings, so gaps in a process are not mistaken for a complete trace. It includes
available publisher comments, declarations, parameters and attribute arguments.
Open AL buffers are read without requiring a save.

This is a **static possible-path timeline**, not a runtime debugger recording.
Branches and loops are labeled as conditional/alternative/repeated. Available
integration-event subscriber source is followed, but subscriber execution
order and bindings are not guaranteed. Missing source, ambiguous overloads,
dynamic custom calls and recursion are documented as coverage warnings rather
than event nodes. External event delivery order is not inferred. Implicit
table/page triggers, runtime errors and subscriber changes can alter the events
that actually fire. The trace is bounded to avoid unbounded recursion or output.

### Generate a project reference

Open **Documentation** in the explorer to preview the Markdown reference
generated from a selected scope. Choose **Project** to document only source
objects in that workspace project, or **AL Package** to document only objects
from the selected analyzed `.app` dependency. Relationships and where-used
references are limited to objects within that selection. Select **Export
Markdown** to choose a destination; the default filename is based on the
selected project or package name.

The report includes package identities and declared dependencies, a narrative
of mapped object relationships, an object-by-object reference, table field
definitions and indexed where-used results, integration-event publisher and
possible subscriber references, diagnostics, and snapshot metadata. Local
source paths are reduced to filenames in the exported document.

The report also states its coverage limitations. In particular, event
trigger and subscriber matches are inferred from indexed event-name references, and
where-used matches are token-based—not compiler-validated bindings. Package
symbols may not include source or detailed locations. Use the report as a
navigation and learning aid, and verify important conclusions against source
and compiler output.

## How the analysis works

The extension builds its index locally from the files already available in
your workspace. It does not contact Business Central or download symbols.

```mermaid
flowchart TD
    A[Open VS Code workspace] --> B[Read app.json manifests]
    B --> C[Find workspace .al files]
    B --> D[Scan each .alpackages directory]
    C --> E[Parse AL object declarations]
    D --> F[Read .app archives]
    F --> G[Parse included AL source]
    F --> H[Read SymbolReference.json]
    E --> I[Combine and deduplicate objects]
    G --> I
    H --> I
    I --> J[Match object relationships]
    I --> K[Index source where-used references]
    J --> L[Render explorer views]
    K --> L
    B --> M[Report manifest and dependency diagnostics]
    F --> M
```

### 1. Discover inputs

For every open workspace folder, the extension reads `app.json` when present,
searches for `.al` files, and enumerates `.app` files directly inside
`.alpackages`. The package directory is scanned directly, so VS Code search
exclusions do not hide it. Package discovery is not recursive.

### 2. Read source and symbols

Workspace AL files are parsed as source. Each `.app` file is opened as a ZIP
archive. The analyzer reads `.al` source entries and supported
`SymbolReference.json` entries when available. A UTF-8 byte-order mark at the
start of `SymbolReference.json` is removed before JSON parsing.

AL source contains richer detail, such as source lines and excerpts. A
symbol-reference-only package can still provide object and field metadata, but
usually does not provide source text or precise source locations.

### 3. Build the object model

Recognized objects are assigned a key scoped by package, kind, and object ID.
This prevents objects with the same numeric ID in different packages from
being treated as identical. Duplicate definitions are consolidated, preferring
an object with source text when one is available.

The simplified model used by the views is:

```mermaid
classDiagram
    class Package {
      name
      publisher
      version
      dependencies
    }
    class ALObject {
      kind
      id
      name
      properties
      sourceLocation
    }
    class Field {
      id
      name
      type
      TableRelation
    }
    class Relationship {
      sourceObject
      targetObject
      type
      conditional
    }
    class Usage {
      referencedObject
      referencingObject
      member
      line
      excerpt
    }
    Package "1" --> "*" ALObject : contains
    ALObject "1" --> "*" Field : defines
    ALObject "1" --> "*" Relationship : relates
    Relationship "*" --> "1" ALObject : targets
    ALObject "1" --> "*" Usage : is referenced by
```

### 4. Infer relationships and usages

The analyzer recognizes several kinds of object relationships, including:

- `TableRelation` declarations on table fields.
- Table, page, and report extension `extends` targets.
- Page/report source tables and report data items.
- AL `Record`, `RecordRef`, and `Database::` references.

Relationship matching uses the names and IDs present in the analyzed objects.
For `TableRelation`, the source field name is kept on the relationship and
conditional `if` clauses are marked for dotted display. These are static
inferences from available source and symbols; they are not compiler-resolved
database relationships.

Where-used indexing tokenizes available source and matches identifiers against
known object, procedure, and field symbols. For fields, it uses nearby table
context where the analyzer can identify it. References in symbol-only package
metadata cannot be discovered without source text.

### 5. Check dependency coverage

Declared dependencies from workspace `app.json` files are matched to available
`.app` package metadata, preferring application IDs when present and otherwise
using package name and publisher. Missing packages and detectable version
mismatches are reported as diagnostics. The extension does not fetch missing
packages or recursively resolve dependencies.

## Installation and first run

### Install a packaged VSIX

1. Obtain a release `.vsix` file.
2. In VS Code, open the Extensions view, select **…**, choose **Install from
   VSIX…**, and select the file.
3. Open a Business Central AL workspace containing `app.json` and, if needed,
   an `.alpackages` directory.
4. Select **BC Explorer** in the Activity Bar and choose a view, or run
   **Business Central Explorer: Open Overview** from the Command Palette.

You can also install from a terminal with:

```sh
code --install-extension ./business-central-explorer-0.2.4.vsix
```

### Run from source

1. Clone or open this repository in VS Code.
2. Install development dependencies and compile:

   ```sh
   npm install
   npm run compile
   ```

3. Press **F5** to launch an Extension Development Host.
4. Open an AL workspace in that host and select the **BC Explorer** Activity
   Bar icon.

The extension declares VS Code `^1.85.0` in its engine compatibility range.
The Development Host uses the workspace compiler and test scripts described
below.

## Understanding the results

### Relationship diagrams

Choose a starting table in **Relationships**. The selected table is placed in
the center; incoming and outgoing TableRelation targets are arranged in
columns on either side. A field name is shown on each connection. If multiple
fields connect the same pair of objects, their names are listed together.

| Appearance | Meaning |
| --- | --- |
| Solid line | Unconditional TableRelation found in the analyzed source. |
| Dotted line | TableRelation contains a conditional `if` clause. |

Use the related-table text filter to narrow connected tables by part of their
name or object ID. Drag the canvas to pan, use the mouse wheel to zoom, and
double-click a table node to open its details.

### Extension Galaxy

Galaxy View answers a different question from the Relationships diagram:
**which objects extend or modify other objects?** It only draws recognized
`extends` relationships between the selected object types. A table extension
connected to its base table is an example; a `TableRelation` is intentionally
not drawn here. Objects are grouped and color-coded by package. Points remain
compact until zoom or filtering makes labels legible.

### Source and read-only package files

Workspace source opens at the relevant line in the editor. If AL source was
embedded in an analyzed `.app` package, **View Source** opens that text in a
read-only virtual editor document. It does not extract or modify the package.
If only symbols are available, the source action is disabled because the
package contains no source file for that object.

### Diagnostics and progress

The Overview lists warnings and errors encountered while reading manifests,
packages, and source. The loading panel shows progress for manifest discovery,
source loading, package exploration, relationship mapping, and where-used
indexing. An unreadable package is reported with its path rather than being
silently treated as a successfully analyzed package.

## Architecture

```mermaid
flowchart LR
    VSCode[VS Code extension host] --> Extension[src/extension.ts]
    Extension --> Discovery[Workspace and package discovery]
    Discovery --> Analyzer[src/analyzer.ts]
    Analyzer --> Parser[src/alParser.ts]
    Analyzer --> Model[src/model.ts]
    Analyzer --> Webview[src/webview.ts]
    Webview -->|messages: view, source, ready| Extension
    Extension -->|analysis and progress| Webview
    Extension --> Editor[VS Code text editor]
```

| File | Responsibility |
| --- | --- |
| `src/extension.ts` | Registers commands and the Activity Bar view; discovers workspace inputs, reports progress, watches for changes, and opens source locations/documents. |
| `src/alParser.ts` | Parses AL object declarations and extracts supported properties, fields, page layout groups, procedures, and integration-event declarations. |
| `src/analyzer.ts` | Reads `.app` archives and symbol metadata, deduplicates objects, checks declared dependencies, builds relationships, and indexes where-used references. |
| `src/analysisIndex.ts` | Stores relationship and usage records in SQLite and serves explorer queries. |
| `src/packageCache.ts`, `src/sharedIndex.ts` | Cache parsed packages and reusable package-to-package indexes across workspaces. |
| `src/eventTimeline.ts` | Traces possible event publisher paths from an AL cursor location and generates timeline documentation. |
| `src/eventTimelineView.ts` | Renders a paged SVG timeline with event documentation and ordering labels. |
| `src/model.ts` | Defines the shared TypeScript types for objects, fields, relationships, usages, packages, diagnostics, and progress phases. |
| `src/webview.ts` | Builds the CSP-protected HTML explorer, navigation, diagrams, filters, details, and source actions. |
| `src/test/` | Contains analyzer and generated-webview regression tests. |

The extension watches AL source files, `app.json`, and `.alpackages/*.app`
files. A change schedules a fresh analysis. The original `.app` files remain
in place; parsed package data is cached by content in VS Code's global
extension storage, along with package-to-package relationship and where-used
indexes. Workspaces with the same package set can reuse those indexes.
References involving project objects are stored in the workspace-specific
index, outside the project folder. Package indexes also account for workspace
page definitions when those can change package reference resolution.

The workspace index is rebuilt atomically on refresh, including when a package
is added, changed, or removed. Both caches are local to the extension host,
disposable, and not synchronized. Old package versions and package-set indexes
remain in global storage; to reclaim their disk space, close VS Code and remove
the extension's global storage directory. Relationship and where-used records
are loaded for the current view instead of sent with the entire analysis.
Object metadata and available source text remain in memory.

SQLite uses a native Node-API binding. An installable VSIX must be packaged
for the operating system and architecture of the extension host, including
remote extension hosts; do not distribute a VSIX built on one platform as a
universal package.

## Development and testing

Requirements: Node.js 22 or later with npm, plus VS Code for running the Extension
Development Host.

```sh
npm install
npm run compile
npm test
```

- `npm run compile` runs the TypeScript compiler (`tsc -p ./`).
- `npm test` compiles the project and runs the Node.js test files in
  `out/test/`.
- `npm run watch` runs the TypeScript compiler in watch mode.
- `npx --yes @vscode/vsce package --target win32-x64` compiles and packages a
  Windows x64 VSIX. Install dependencies and package separately on each target
  platform and architecture.

The tests cover AL parsing, relationship and where-used analysis, package
discovery and metadata, and the generated webview's expected markup and
behavior hooks.

## Troubleshooting

| Symptom | Things to check |
| --- | --- |
| No objects appear | Open the AL project folder in the VS Code workspace and check that its `.al` files are within the workspace. |
| A dependency is reported missing | Confirm the expected `.app` file is directly inside that workspace folder's `.alpackages` directory and that its package identity/version matches `app.json`. |
| A package appears with a diagnostic | Read the diagnostic path and message in Overview. The file may not be a readable ZIP archive or may not contain supported AL source or symbol metadata. |
| A package object's source action is unavailable | The package may contain only `SymbolReference.json`. Source navigation requires AL source text to be present in the package. |
| A relationship is absent | Relationship mapping depends on supported declarations and matching object names/IDs in the analyzed workspace and packages. This static explorer is not an AL compiler or a complete semantic resolver. |

## Contributing and licensing

Contributions should include focused tests for behavior changes. Run
`npm test` before submitting changes, and keep user-facing documentation in
sync with changes to the explorer.

**License status:** this repository currently has no `LICENSE` file. Ask the
maintainers about licensing before redistributing or using the project beyond
what copyright law otherwise permits.
