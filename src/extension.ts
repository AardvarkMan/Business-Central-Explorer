import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  AnalysisProgress,
  analyzeFiles,
  discoverAppPackages,
  parseAppManifest,
} from "./analyzer";
import {
  Analysis,
  DiagnosticInfo,
  ObjectInfo,
  PackageMetadata,
  SourceInput,
} from "./model";
import { createExplorerHtml, ExplorerProgress, ExplorerView } from "./webview";
import { createDocumentationMarkdown, DocumentationScope } from "./documentation";
import { AnalysisIndex } from "./analysisIndex";
import { GlobalPackageCache } from "./packageCache";
import { SharedAnalysisIndex } from "./sharedIndex";
import { parseAlFile } from "./alParser";
import { bindTimelineSource, createEventTimeline, createEventTimelineMarkdown, isTimelineSource } from "./eventTimeline";
import { createEventTimelineHtml } from "./eventTimelineView";

const viewCommands: Array<{ id: string; label: string; view: ExplorerView; icon: string }> = [
  { id: "overview", label: "Overview", view: "overview", icon: "home" },
  { id: "relationships", label: "Relationships", view: "relationships", icon: "references" },
  { id: "galaxy", label: "Galaxy View", view: "galaxy", icon: "symbol-misc" },
  { id: "tables", label: "Tables", view: "tables", icon: "table" },
  { id: "pages", label: "Pages", view: "pages", icon: "browser" },
  { id: "reports", label: "Reports", view: "reports", icon: "graph" },
  { id: "integrationEvents", label: "Integration Events", view: "integrationEvents", icon: "zap" },
  { id: "documentation", label: "Documentation", view: "documentation", icon: "book" },
];

class ExplorerTreeProvider implements vscode.TreeDataProvider<ExplorerTreeItem> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private getAnalysis: () => Analysis | undefined) {}

  refresh(): void {
    this.changed.fire();
  }

  getTreeItem(item: ExplorerTreeItem): vscode.TreeItem {
    return item;
  }

  getChildren(): ExplorerTreeItem[] {
    const analysis = this.getAnalysis();
    return viewCommands.map((item) => {
      const count = analysis ? viewCount(analysis, item.view) : undefined;
      const treeItem = new ExplorerTreeItem(
        count === undefined ? item.label : `${item.label} · ${count}`,
        vscode.TreeItemCollapsibleState.None,
      );
      treeItem.iconPath = new vscode.ThemeIcon(item.icon);
      treeItem.command = {
        command: `businessCentralExplorer.${item.id}`,
        title: item.label,
      };
      return treeItem;
    });
  }
}

class ExplorerTreeItem extends vscode.TreeItem {}

let analysis: Analysis | undefined;
let workspaceIndex: AnalysisIndex | undefined;
let analysisIndex: SharedAnalysisIndex | undefined;
let packageCache: GlobalPackageCache | undefined;
let indexCounts = { relationships: 0, usages: 0 };
let storagePath: string | undefined;
let globalStoragePath: string;
let currentPanel: vscode.WebviewPanel | undefined;
let currentView: ExplorerView = "overview";
let extensionUri: vscode.Uri;
let extensionVersion = "unknown";
let refreshTimeout: ReturnType<typeof setTimeout> | undefined;
let refreshInProgress: Promise<void> | undefined;
let refreshAgain = false;
let explorerProgress: ExplorerProgress | undefined;
const disposables: vscode.Disposable[] = [];
let treeProvider: ExplorerTreeProvider;
let sourceDocumentSequence = 0;
let lastTimelineEditor: vscode.TextEditor | undefined;
const embeddedSourceDocuments = new Map<string, string>();
const embeddedSourceOwners = new Map<string, string>();

class EmbeddedSourceProvider implements vscode.TextDocumentContentProvider {
  provideTextDocumentContent(uri: vscode.Uri): string {
    const content = embeddedSourceDocuments.get(uri.toString());
    if (content === undefined) {
      throw new Error(`No embedded source is registered for ${uri.path}.`);
    }
    return content;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  storagePath = context.storageUri?.fsPath;
  globalStoragePath = context.globalStorageUri.fsPath;
  extensionUri = context.extensionUri;
  extensionVersion = context.extension.packageJSON.version ?? extensionVersion;
  const rememberSourceEditor = (editor: vscode.TextEditor | undefined): void => {
    if (editor && isTimelineSource(editor.document.languageId, editor.document.uri.path)) lastTimelineEditor = editor;
  };
  rememberSourceEditor(vscode.window.activeTextEditor);
  treeProvider = new ExplorerTreeProvider(() => analysis);
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(rememberSourceEditor),
    vscode.window.registerTreeDataProvider("businessCentralExplorer.explorer", treeProvider),
    vscode.workspace.registerTextDocumentContentProvider(
      "business-central-explorer-source",
      new EmbeddedSourceProvider(),
    ),
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme === "business-central-explorer-source") {
        embeddedSourceDocuments.delete(document.uri.toString());
        embeddedSourceOwners.delete(document.uri.toString());
      }
    }),
  );

  for (const command of viewCommands) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`businessCentralExplorer.${command.id}`, () =>
        openExplorer(command.view),
      ),
    );
  }
  context.subscriptions.push(
    vscode.commands.registerCommand("businessCentralExplorer.open", () => openExplorer("overview")),
    vscode.commands.registerCommand("businessCentralExplorer.refresh", () => refreshAnalysis()),
    vscode.commands.registerCommand("businessCentralExplorer.eventTimeline", () => generateEventOutput("timeline")),
    vscode.commands.registerCommand("businessCentralExplorer.eventDocumentation", () => generateEventOutput("documentation")),
  );

  const watcher = vscode.workspace.createFileSystemWatcher("**/*.al");
  disposables.push(
    watcher,
    watcher.onDidChange(scheduleRefresh),
    watcher.onDidCreate(scheduleRefresh),
    watcher.onDidDelete(scheduleRefresh),
  );
  const packageWatcher = vscode.workspace.createFileSystemWatcher("**/.alpackages/*.app");
  disposables.push(
    packageWatcher,
    packageWatcher.onDidChange(scheduleRefresh),
    packageWatcher.onDidCreate(scheduleRefresh),
    packageWatcher.onDidDelete(scheduleRefresh),
  );
  const manifestWatcher = vscode.workspace.createFileSystemWatcher("**/app.json");
  disposables.push(
    manifestWatcher,
    manifestWatcher.onDidChange(scheduleRefresh),
    manifestWatcher.onDidCreate(scheduleRefresh),
    manifestWatcher.onDidDelete(scheduleRefresh),
  );
  disposables.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.languageId === "al") {
        scheduleRefresh();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(scheduleRefresh),
    vscode.workspace.onDidCreateFiles(scheduleRefresh),
    vscode.workspace.onDidDeleteFiles(scheduleRefresh),
    vscode.workspace.onDidRenameFiles(scheduleRefresh),
  );

  context.subscriptions.push(...disposables);
  if (vscode.workspace.workspaceFolders?.length) {
    void refreshAnalysis();
  }
}

export async function deactivate(): Promise<void> {
  if (refreshTimeout) {
    clearTimeout(refreshTimeout);
  }
  for (const disposable of disposables) {
    disposable.dispose();
  }
  await refreshInProgress;
  await analysisIndex?.close();
  await workspaceIndex?.close();
  await packageCache?.close();
}

async function generateEventOutput(output: "timeline" | "documentation"): Promise<void> {
  const activeEditor = vscode.window.activeTextEditor;
  const editor = activeEditor && isTimelineSource(activeEditor.document.languageId, activeEditor.document.uri.path)
    ? activeEditor : lastTimelineEditor;
  if (!editor || editor.document.isClosed) {
    void vscode.window.showWarningMessage("Select an AL or .dal source editor before generating event documentation or a timeline.");
    return;
  }
  const location = editor.selection.active;
  const virtualSource = editor.document.uri.scheme !== "file";
  const sourcePath = virtualSource ? editor.document.uri.toString() : editor.document.uri.fsPath;
  const sourceContent = editor.document.getText();
  const sourceObjectKey = embeddedSourceOwners.get(editor.document.uri.toString());
  const buffers = vscode.workspace.textDocuments
    .filter((document) => isTimelineSource(document.languageId, document.uri.path) && document.uri.scheme === "file")
    .map((document) => ({ path: document.uri.fsPath, content: document.getText() }));
  try {
    await refreshAnalysis();
    if (!analysis?.objects.length) throw new Error("No readable AL objects are available. Resolve the analysis diagnostics first.");
    let objects = [...analysis.objects];
    for (const buffer of buffers) {
      const owner = objects.find((object) => normalizePath(object.sourcePath) === normalizePath(buffer.path));
      const metadata = owner
        ? analysis.packages.find((item) => item.name === owner.packageName && !item.path.toLowerCase().endsWith(".app"))
        : analysis.packages.find((item) => !item.path.toLowerCase().endsWith(".app") &&
            normalizePath(buffer.path).startsWith(normalizePath(path.dirname(item.path)) + path.sep));
      if (!metadata) continue;
      objects = objects.filter((object) => normalizePath(object.sourcePath) !== normalizePath(buffer.path));
      objects.push(...parseAlFile({
        path: buffer.path, content: buffer.content, sourceType: "workspace", packageName: metadata.name,
      }, metadata));
    }
    if (virtualSource || !objects.some((object) => normalizePath(object.sourcePath) === normalizePath(sourcePath))) {
      objects = bindTimelineSource(objects, sourcePath, sourceContent, sourceObjectKey);
    }
    const timeline = createEventTimeline(objects, sourcePath, location.line + 1, location.character);
    if (output === "documentation") {
      const document = await vscode.workspace.openTextDocument({
        language: "markdown", content: createEventTimelineMarkdown(timeline),
      });
      await vscode.window.showTextDocument(document, {
        viewColumn: vscode.ViewColumn.Beside, preview: false,
      });
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "businessCentralExplorer.eventTimeline",
      `Event Timeline: ${timeline.object.name}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true, localResourceRoots: [] },
    );
    panel.webview.html = createEventTimelineHtml(timeline);
    const subscription = panel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!message || typeof message !== "object" ||
          !("type" in message) || message.type !== "openTimelineCallSite") return;
      if (!("index" in message) || typeof message.index !== "number" ||
          !Number.isSafeInteger(message.index) || message.index < 0 || message.index >= timeline.entries.length) return;
      const entry = timeline.entries[message.index];
      const caller = entry.callSite ?? entry.object;
      try {
        const virtualSource = !path.isAbsolute(caller.sourcePath) && /^[a-z][a-z0-9+.-]*:/i.test(caller.sourcePath);
        if (caller.sourceType === "package" || virtualSource) {
          await openEmbeddedSource(caller, entry.line);
        } else {
          const sourceDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(caller.sourcePath));
          await revealSourceLine(sourceDocument, entry.line - 1);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(`Could not open the event calling point: ${errorMessage(error)}`);
      }
    });
    panel.onDidDispose(() => subscription.dispose());
    disposables.push(panel);
  } catch (error) {
    void vscode.window.showErrorMessage(`Could not generate event ${output}: ${errorMessage(error)}`);
  }
}

async function revealSourceLine(document: vscode.TextDocument, line: number): Promise<void> {
  const editor = await vscode.window.showTextDocument(document, {
    viewColumn: vscode.ViewColumn.One,
    preview: false,
  });
  const position = new vscode.Position(Math.min(Math.max(0, line), document.lineCount - 1), 0);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
}

async function openEmbeddedSource(sourceObject: ObjectInfo, line: number): Promise<void> {
  if (!sourceObject.sourceText) throw new Error("The requested dependency AL source is not available.");
  const archiveEntry = sourceObject.sourcePath.split("!/").pop() ?? "";
  const fileName = path.posix.basename(archiveEntry.replace(/\\/g, "/")) || `${sourceObject.name}.al`;
  const extension = path.extname(fileName).toLowerCase();
  const safeExtension = extension === ".dal" ? ".dal" : ".al";
  const safeName = extension === ".al" || extension === ".dal"
    ? fileName
    : `${path.basename(fileName, extension) || "source"}${safeExtension}`;
  const uri = vscode.Uri.from({
    scheme: "business-central-explorer-source",
    path: `/${++sourceDocumentSequence}/${safeName}`,
  });
  embeddedSourceDocuments.set(uri.toString(), sourceObject.sourceText);
  embeddedSourceOwners.set(uri.toString(), sourceObject.key);
  try {
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.languages.setTextDocumentLanguage(document, "al");
    await revealSourceLine(document, line - sourceObject.line);
  } catch (error) {
    embeddedSourceDocuments.delete(uri.toString());
    embeddedSourceOwners.delete(uri.toString());
    throw error;
  }
}

async function openExplorer(view: ExplorerView): Promise<void> {
  if (!vscode.workspace.workspaceFolders?.length) {
    void vscode.window.showInformationMessage(
      "Open a Business Central AL workspace to use Business Central Explorer.",
    );
    return;
  }
  currentView = view;
  let createdPanel = false;
  let panelToInitialize: vscode.WebviewPanel | undefined;
  if (!currentPanel) {
    createdPanel = true;
    currentPanel = vscode.window.createWebviewPanel(
      "businessCentralExplorer",
      "Business Central Explorer",
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "resources")],
      },
    );
    currentPanel.onDidDispose(() => {
      currentPanel = undefined;
    });
    panelToInitialize = currentPanel;
    currentPanel.webview.onDidReceiveMessage(async (message: unknown) => {
      const requestingPanel = currentPanel;
      if (isReadyMessage(message)) {
        void currentPanel?.webview.postMessage({
          type: "progress",
          progress: explorerProgress,
        });
        return;
      }
      if (isSetViewMessage(message)) {
        currentView = message.view;
        return;
      }
      if (isIndexRequest(message)) {
        try {
          if (refreshInProgress) await refreshInProgress;
          if (!analysisIndex) throw new Error("The analysis index is not available.");
          const result = message.kind === "relationships"
            ? await analysisIndex.relationships(message.mode)
            : await analysisIndex.usages({
                symbolKey: message.symbolKey,
                member: message.member,
                query: message.query,
                limit: message.limit,
              });
          if (currentPanel === requestingPanel) {
            void requestingPanel?.webview.postMessage({ type: "indexResult", id: message.id, generation: message.generation, result });
          }
        } catch (error) {
          if (currentPanel === requestingPanel) {
            void requestingPanel?.webview.postMessage({ type: "indexResult", id: message.id, generation: message.generation, error: errorMessage(error) });
          }
        }
        return;
      }
      if (isOpenSourceDocumentMessage(message)) {
        const sourceObject = analysis?.objects.find((object) => object.key === message.objectKey);
        if (!sourceObject?.sourceText) {
          void vscode.window.showWarningMessage(
            "The requested dependency AL source is not available in the current analysis.",
          );
          return;
        }
        try {
          await openEmbeddedSource(sourceObject, message.line);
        } catch (error) {
          void vscode.window.showWarningMessage(
            `Could not open the embedded AL source: ${errorMessage(error)}`,
          );
        }
        return;
      }
      if (isDocumentationRequestMessage(message, analysis)) {
        const scope: DocumentationScope = {
          kind: message.scopeKind,
          name: message.scopeName,
        };
        let markdown: string;
        try {
          if (refreshInProgress) await refreshInProgress;
          if (!analysisIndex || !analysis) throw new Error("The analysis index is not available.");
          const indexScope = { name: scope.name, sourceType: scope.kind === "project" ? "workspace" : "package" };
          const [relationships, usages] = await Promise.all([
            analysisIndex.relationships("all", indexScope),
            analysisIndex.usages({ scope: indexScope }),
          ]);
          markdown = createDocumentationMarkdown({ ...analysis, relationships, usages }, new Date().toISOString(), scope);
        } catch (error) {
          void vscode.window.showErrorMessage(`Could not generate the reference: ${errorMessage(error)}`);
          return;
        }
        if (message.type === "generateDocumentation") {
          void currentPanel?.webview.postMessage({
            type: "documentationGenerated",
            scopeKind: scope.kind,
            scopeName: scope.name,
            markdown,
          });
          return;
        }
        const safeName = scope.name.replace(/[<>:"/\\|?*]/g, "-");
        const defaultUri = vscode.workspace.workspaceFolders?.[0]
          ? vscode.Uri.joinPath(
              vscode.workspace.workspaceFolders[0].uri,
              `${safeName}-REFERENCE.md`,
            )
          : undefined;
        const destination = await vscode.window.showSaveDialog({
          defaultUri,
          filters: { "Markdown files": ["md"] },
          saveLabel: "Export Reference",
        });
        if (destination) {
          try {
            await fs.writeFile(destination.fsPath, markdown, "utf8");
            void vscode.window.showInformationMessage(
              `Business Central reference exported to ${destination.fsPath}.`,
            );
          } catch (error) {
            void vscode.window.showErrorMessage(
              `Could not export the Business Central reference: ${errorMessage(error)}`,
            );
          }
        }
        return;
      }
      if (!isOpenLocationMessage(message)) {
        return;
      }
      try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(message.path));
        await revealSourceLine(document, message.line - 1);
      } catch (error) {
        void vscode.window.showWarningMessage(
          `Could not open the AL source location: ${errorMessage(error)}`,
        );
      }
    });
  } else {
    currentPanel.reveal(vscode.ViewColumn.One);
    void currentPanel.webview.postMessage({ type: "setView", view });
  }
  if (createdPanel) {
    setPanelHtml(emptyAnalysis(), explorerProgress ?? {
      message: "Opening explorer…",
    });
    setTimeout(() => {
      if (currentPanel && currentPanel === panelToInitialize) {
        updatePanel();
      }
    }, 0);
  }
  if (!analysis && !refreshInProgress) {
    void refreshAnalysis();
  }
}

async function refreshAnalysis(): Promise<void> {
  if (refreshInProgress) {
    refreshAgain = true;
    return refreshInProgress;
  }
  setProgress({ message: "Starting workspace analysis…", phase: "manifests" });
  refreshInProgress = (async () => {
    do {
      refreshAgain = false;
      try {
        await doRefreshAnalysis();
      } catch (error) {
        const message = `Could not scan the current workspace: ${errorMessage(error)}`;
        indexCounts = { relationships: 0, usages: 0 };
        analysis = {
          objects: [],
          relationships: [],
          usages: [],
          packages: [],
          packageDependencies: [],
          diagnostics: [{ severity: "error", message }],
          analyzedAt: new Date().toISOString(),
        };
        treeProvider.refresh();
        updatePanel();
        void vscode.window.showErrorMessage(message);
      }
    } while (refreshAgain);
  })().finally(async () => {
    refreshInProgress = undefined;
    explorerProgress = undefined;
    postProgress();
    await new Promise<void>((resolve) => setImmediate(resolve));
    updatePanel();
  });
  return refreshInProgress;
}

async function doRefreshAnalysis(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.length) {
    indexCounts = { relationships: 0, usages: 0 };
    analysis = {
      objects: [],
      relationships: [],
      usages: [],
      packages: [],
      packageDependencies: [],
      diagnostics: [{
        severity: "warning",
        message: "Open a Business Central AL workspace to begin analysis.",
      }],
      analyzedAt: new Date().toISOString(),
    };
    treeProvider.refresh();
    updatePanel();
    return;
  }

  const diagnostics: DiagnosticInfo[] = [];
  setProgress({ message: "Reading AL workspace manifests…", phase: "manifests", completed: 0, total: folders.length });
  const workspaces: PackageMetadata[] = [];
  const rootByPath = new Map<string, PackageMetadata>();
  for (const folder of folders) {
    const manifestPath = path.join(folder.uri.fsPath, "app.json");
    let metadata: PackageMetadata = {
      name: folder.name,
      path: manifestPath,
    };
    try {
      const contents = await fs.readFile(manifestPath, "utf8");
      metadata = parseAppManifest(contents, manifestPath, folder.name);
      try {
        JSON.parse(contents);
      } catch (error) {
        diagnostics.push({
          severity: "warning",
          sourcePath: manifestPath,
          message: `Unable to parse app.json: ${errorMessage(error)}`,
        });
      }
    } catch (error) {
      if (!isMissingFile(error)) {
        diagnostics.push({
          severity: "warning",
          sourcePath: manifestPath,
          message: `Unable to read app.json: ${errorMessage(error)}`,
        });
      }
    }
    workspaces.push(metadata);
    rootByPath.set(normalizePath(folder.uri.fsPath), metadata);
    setProgress({
      message: `Read workspace manifest (${workspaces.length} of ${folders.length})`,
      phase: "manifests",
      completed: workspaces.length,
      total: folders.length,
    });
  }

  const sourceInputs: SourceInput[] = [];
  setProgress({ message: "Finding AL source files…", phase: "sources", completed: 0, total: 1 });
  const sourceUris = await vscode.workspace.findFiles(
    "**/*.al",
    "**/{.alpackages,node_modules,.git}/**",
  );
  for (const [index, uri] of sourceUris.entries()) {
    const root = rootForPath(uri.fsPath, rootByPath);
    if (!root) {
      continue;
    }
    try {
      sourceInputs.push({
        path: uri.fsPath,
        content: await fs.readFile(uri.fsPath, "utf8"),
        sourceType: "workspace",
        packageName: root.name,
      });
    } catch (error) {
      diagnostics.push({
        severity: "warning",
        sourcePath: uri.fsPath,
        message: `Unable to read AL source: ${errorMessage(error)}`,
      });
    }
    setProgress({
      message: `Reading AL sources (${index + 1} of ${sourceUris.length})`,
      phase: "sources",
      completed: index + 1,
      total: sourceUris.length,
    });
  }
  setProgress({
    message: `Loaded ${sourceInputs.length} AL source file${sourceInputs.length === 1 ? "" : "s"}`,
    phase: "sources",
    completed: sourceUris.length,
    total: sourceUris.length,
  });

  setProgress({ message: "Scanning .alpackages directories…", phase: "packages", completed: 0, total: 1 });
  const discoveredPackages = await discoverAppPackages(
    folders.map((folder) => folder.uri.fsPath),
  );
  diagnostics.push(...discoveredPackages.diagnostics);
  const packagePaths = discoveredPackages.paths;
  setProgress({
    message: `Preparing ${packagePaths.length} dependency package${packagePaths.length === 1 ? "" : "s"}…`,
    phase: "packages",
    completed: 0,
    total: Math.max(1, packagePaths.length),
  });
  try {
    if (!storagePath) throw new Error("Workspace-local storage is not available.");
    if (!workspaceIndex || !packageCache) {
      await fs.mkdir(storagePath, { recursive: true });
      await fs.mkdir(globalStoragePath, { recursive: true });
      workspaceIndex ??= await AnalysisIndex.open(path.join(storagePath, "analysis.sqlite"));
      packageCache ??= await GlobalPackageCache.open(path.join(globalStoragePath, "packages.sqlite"), extensionVersion);
    }
    const nextIndex = new SharedAnalysisIndex(workspaceIndex, path.join(globalStoragePath, "package-indexes"), extensionVersion);
    await nextIndex.begin();
    let nextAnalysis: Analysis;
    try {
      nextAnalysis = await analyzeFiles(
        sourceInputs,
        packagePaths,
        workspaces,
        (progress) => setProgress(progress),
        nextIndex,
        packageCache,
      );
      await nextIndex.commit();
    } catch (error) {
      try {
        await nextIndex.rollback();
      } finally {
        await nextIndex.close();
      }
      throw error;
    }
    indexCounts = await nextIndex.counts();
    await analysisIndex?.close();
    analysisIndex = nextIndex;
    analysis = nextAnalysis;
    analysis.diagnostics.unshift(...diagnostics);
    if (sourceInputs.length === 0) {
      analysis.diagnostics.unshift({
        severity: "warning",
        message: "No AL source files were found in the current workspace.",
      });
    }
  } catch (error) {
    indexCounts = { relationships: 0, usages: 0 };
    await analysisIndex?.close();
    analysisIndex = undefined;
    analysis = {
      objects: [],
      relationships: [],
      usages: [],
      packages: workspaces.map((item) => ({
        ...item,
        objectCount: 0,
        dependencies: item.dependencies ?? [],
      })),
      packageDependencies: [],
      diagnostics: [
        ...diagnostics,
        {
          severity: "error",
          message: `Analysis failed: ${errorMessage(error)}`,
        },
      ],
      analyzedAt: new Date().toISOString(),
    };
    void vscode.window.showErrorMessage(`Business Central Explorer analysis failed: ${errorMessage(error)}`);
  }
  setProgress({
    message: "Finalizing analysis and preparing the explorer…",
    phase: "finalizing",
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  treeProvider.refresh();
}

function scheduleRefresh(): void {
  if (refreshTimeout) {
    clearTimeout(refreshTimeout);
  }
  refreshTimeout = setTimeout(() => {
    refreshTimeout = undefined;
    void refreshAnalysis();
  }, 450);
}

function updatePanel(): void {
  if (currentPanel) {
    setPanelHtml(analysis ?? emptyAnalysis(), explorerProgress);
  }
}

function setPanelHtml(snapshot: Analysis, progress?: ExplorerProgress): void {
  if (currentPanel) {
    const logo = currentPanel.webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "resources", "aardvark-labs-logo.jpg"),
    );
    currentPanel.webview.html = createExplorerHtml(
      currentPanel.webview.cspSource,
      logo.toString(),
      snapshot,
      currentView,
      progress,
      extensionVersion,
      indexCounts,
    );
  }
}

function emptyAnalysis(): Analysis {
  return {
    objects: [],
    relationships: [],
    usages: [],
    packages: [],
    packageDependencies: [],
    diagnostics: [],
    analyzedAt: new Date().toISOString(),
  };
}

function setProgress(progress: AnalysisProgress): void {
  explorerProgress = progress;
  postProgress();
}

function postProgress(): void {
  if (currentPanel) {
    void currentPanel.webview.postMessage({
      type: "progress",
      progress: explorerProgress,
    });
  }
}

function viewCount(snapshot: Analysis, view: ExplorerView): number {
  switch (view) {
    case "overview":
      return snapshot.objects.length;
    case "relationships":
      return indexCounts.relationships;
    case "galaxy":
      return snapshot.objects.length;
    case "tables":
      return snapshot.objects.filter((item) => item.kind === "table" || item.kind === "tableextension").length;
    case "whereUsed":
      return indexCounts.usages;
    case "pages":
      return snapshot.objects.filter((item) => item.kind === "page" || item.kind === "pageextension").length;
    case "reports":
      return snapshot.objects.filter((item) => item.kind === "report" || item.kind === "reportextension").length;
    case "integrationEvents":
      return snapshot.objects.reduce((sum, item) => sum + item.integrationEvents.length, 0);
    case "documentation":
      return snapshot.objects.length;
  }
}

type IndexRequest =
  | { type: "queryIndex"; id: number; generation: string; kind: "relationships"; mode: "all" | "table" | "extends" | "associated" }
  | { type: "queryIndex"; id: number; generation: string; kind: "usages"; symbolKey?: string; member?: string; query?: string; limit?: number };

function isIndexRequest(value: unknown): value is IndexRequest {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  if (message.type !== "queryIndex" || !Number.isSafeInteger(message.id) || typeof message.generation !== "string") return false;
  if (message.kind === "relationships") {
    return ["all", "table", "extends", "associated"].includes(String(message.mode));
  }
  return message.kind === "usages" &&
    (message.symbolKey === undefined || typeof message.symbolKey === "string") &&
    (message.member === undefined || typeof message.member === "string") &&
    (message.query === undefined || typeof message.query === "string") &&
    (message.limit === undefined || (Number.isSafeInteger(message.limit) && Number(message.limit) > 0 && Number(message.limit) <= 500));
}

function rootForPath(
  filePath: string,
  roots: Map<string, PackageMetadata>,
): PackageMetadata | undefined {
  const normalized = normalizePath(filePath);
  let bestMatch: string | undefined;
  for (const root of roots.keys()) {
    if (
      (normalized === root || normalized.startsWith(`${root}${path.sep}`)) &&
      (!bestMatch || root.length > bestMatch.length)
    ) {
      bestMatch = root;
    }
  }
  return bestMatch ? roots.get(bestMatch) : undefined;
}

function normalizePath(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isMissingFile(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function isOpenLocationMessage(
  value: unknown,
): value is { type: "openLocation"; path: string; line: number } {
  if (!value || typeof value !== "object") {
    return false;
  }
  const message = value as Record<string, unknown>;
  return (
    message.type === "openLocation" &&
    typeof message.path === "string" &&
    path.isAbsolute(message.path) &&
    typeof message.line === "number" &&
    Number.isFinite(message.line)
  );
}

function isOpenSourceDocumentMessage(
  value: unknown,
): value is { type: "openSourceDocument"; objectKey: string; line: number } {
  if (!value || typeof value !== "object") {
    return false;
  }
  const message = value as Record<string, unknown>;
  return (
    message.type === "openSourceDocument" &&
    typeof message.objectKey === "string" &&
    typeof message.line === "number" &&
    Number.isFinite(message.line)
  );
}

function isDocumentationRequestMessage(
  value: unknown,
  snapshot: Analysis | undefined,
): value is {
  type: "exportDocumentation" | "generateDocumentation";
  scopeKind: "project" | "package";
  scopeName: string;
} {
  if (!snapshot || !value || typeof value !== "object") {
    return false;
  }
  const message = value as Record<string, unknown>;
  if (
    (message.type !== "exportDocumentation" && message.type !== "generateDocumentation") ||
    (message.scopeKind !== "project" && message.scopeKind !== "package") ||
    typeof message.scopeName !== "string"
  ) {
    return false;
  }
  return snapshot.objects.some((object) =>
    object.packageName === message.scopeName &&
    object.sourceType === (message.scopeKind === "project" ? "workspace" : "package"),
  ) || (
    message.scopeKind === "package" &&
    snapshot.packages.some((pkg) => pkg.name === message.scopeName)
  );
}

function isSetViewMessage(value: unknown): value is { type: "setView"; view: ExplorerView } {
  if (!value || typeof value !== "object") {
    return false;
  }
  const message = value as Record<string, unknown>;
  return (
    message.type === "setView" &&
    (message.view === "whereUsed" || viewCommands.some((item) => item.view === message.view))
  );
}

function isReadyMessage(value: unknown): boolean {
  return !!value && typeof value === "object" && (value as Record<string, unknown>).type === "ready";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
