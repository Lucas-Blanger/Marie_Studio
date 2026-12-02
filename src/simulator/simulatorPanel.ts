import * as vscode from "vscode";
import { assemble, AssembleResult } from "../assembler/assembler";
import { SimulatorEngine } from "./simulatorEngine";
import { getHtmlForWebview } from "./simulatorHtml";

export class MarieSimulatorPanel {
  public static currentPanel: MarieSimulatorPanel | undefined;
  private readonly _panel: vscode.WebviewPanel;
  private readonly _extensionUri: vscode.Uri;
  private _disposables: vscode.Disposable[] = [];

  private _engine: SimulatorEngine = new SimulatorEngine();
  private _assemblyResult?: AssembleResult;
  private _sourceEditor?: vscode.TextEditor;
  private _sourceOutdated = false;
  private _breakpoints = new Set<number>();
  private static _breakpointDecoration = vscode.window.createTextEditorDecorationType({
    gutterIconPath: vscode.Uri.parse("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Ccircle cx='8' cy='8' r='6' fill='%23e5484d'/%3E%3C/svg%3E"),
    gutterIconSize: "contain",
  });

  public static toggleBreakpoint(editor: vscode.TextEditor) {
    if (editor.document.languageId !== "marie") return;
    const panel = MarieSimulatorPanel.currentPanel;
    if (!panel || panel._sourceEditor?.document.uri.toString() !== editor.document.uri.toString()) {
      vscode.window.showInformationMessage("Abra o simulador deste arquivo para marcar breakpoints.");
      return;
    }
    const line = editor.selection.active.line + 1;
    if (panel._breakpoints.has(line)) panel._breakpoints.delete(line);
    else panel._breakpoints.add(line);
    panel.showBreakpoints();
  }

  private showBreakpoints() {
    this._sourceEditor?.setDecorations(MarieSimulatorPanel._breakpointDecoration,
      [...this._breakpoints].map(line => new vscode.Range(line - 1, 0, line - 1, 0)));
  }

  private static _decorationType = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(255, 200, 0, 0.25)",
    isWholeLine: true,
    border: "1px solid rgba(255, 200, 0, 0.6)",
  });

  public static createOrShow(extensionUri: vscode.Uri) {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== "marie") {
      vscode.window.showErrorMessage(
        "Abra um arquivo MARIE Assembly (.mas) antes de iniciar o simulador.",
      );
      return;
    }

    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;

    if (MarieSimulatorPanel.currentPanel) {
      MarieSimulatorPanel.currentPanel._panel.reveal(column);
      MarieSimulatorPanel.currentPanel.loadEditor(editor);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "marieSimulator",
      "MARIE Visual Simulator",
      column || vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "out")],
      },
    );

    MarieSimulatorPanel.currentPanel = new MarieSimulatorPanel(
      panel,
      extensionUri,
      editor,
    );
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    editor: vscode.TextEditor,
  ) {
    this._panel = panel;
    this._extensionUri = extensionUri;

    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.toString() !== this._sourceEditor?.document.uri.toString() || event.contentChanges.length === 0) return;
      this._sourceOutdated = true;
      this.sendStateToWebview();
    }, null, this._disposables);

    this._panel.webview.onDidReceiveMessage(
      async (message) => {
        switch (message.command) {
          case "ready":
            this.sendStateToWebview();
            break;
          case "reassemble":
            if (this._sourceEditor) this.loadEditor(this._sourceEditor);
            break;
          case "step":
            await this.step(message.auto === true, message.skipBreakpoint === true);
            break;
          case "back":
          case "forward":
            if (this.isBlocked()) break;
            if (this._engine.navigateHistory(message.command === "back" ? -1 : 1)) {
              this.highlightCurrentLine();
              this.sendStateToWebview();
            }
            break;
          case "reset":
            if (!this.isBlocked()) this.reset();
            break;
          case "inputProvided":
            await this.handleInput(message.value);
            break;
        }
      },
      null,
      this._disposables,
    );

    this.loadEditor(editor);
  }

  public loadEditor(editor: vscode.TextEditor) {
    if (this._sourceEditor && this._sourceEditor.document.uri.toString() !== editor.document.uri.toString()) {
      this._sourceEditor.setDecorations(MarieSimulatorPanel._breakpointDecoration, []);
      this._breakpoints.clear();
    }
    this._sourceEditor = editor;
    this._sourceOutdated = false;
    this.showBreakpoints();
    const source = editor.document.getText();
    this._assemblyResult = assemble(source);

    if (this._assemblyResult.errors.length > 0) {
      vscode.window.showWarningMessage(
        "O arquivo possui erros de montagem. Corrija-os para simular com precisão.",
      );
    }

    this.reset();
  }

  private reset() {
    if (this._assemblyResult) {
      this._engine.loadAssembly(this._assemblyResult);
    }
    this._panel.webview.html = getHtmlForWebview();
    this.highlightCurrentLine();
    this.sendStateToWebview();
  }

  private async step(auto = false, skipBreakpoint = false): Promise<boolean> {
    if (this.isBlocked()) {
      this.sendStateToWebview();
      return false;
    }
    const line = this._assemblyResult?.addressToLineMap.find(item => item.address === this._engine.pc)?.lineNumber;
    if (auto && !skipBreakpoint && line !== undefined && this._breakpoints.has(line)) {
      this.highlightCurrentLine(true);
      this.sendStateToWebview("Breakpoint na linha " + line, true);
      return false;
    }
    let logMsg = "";
    const success = this._engine.step((msg) => {
      logMsg = msg;
    });

    this.highlightCurrentLine();
    this.sendStateToWebview(logMsg);
    return success;
  }

  private async handleInput(valueStr: string) {
    if (this.isBlocked() || this._engine.status !== "waiting_input") return;
    const value = parseInt(valueStr, 10);
    if (isNaN(value)) {
      vscode.window.showErrorMessage("Por favor, digite um número inteiro válido.");
      return;
    }

    this._engine.handleInput(value);
    this.highlightCurrentLine();
    this.sendStateToWebview(`INPUT recebido: ${value}`);
  }

  private highlightCurrentLine(atBreakpoint = false) {
    if (!this._sourceEditor || !this._assemblyResult) return;

    const currentPc = this._engine.pc;
    const status = this._engine.status;

    const targetAddr =
      !atBreakpoint && (status === "running" || status === "paused" || status === "waiting_input")
        ? Math.max(0, currentPc - 1)
        : currentPc;

    const mapItem = this._assemblyResult.addressToLineMap.find(
      (item) => item.address === targetAddr,
    );

    if (mapItem) {
      const lineIndex = Math.max(0, mapItem.lineNumber - 1);
      const range = new vscode.Range(lineIndex, 0, lineIndex, 200);
      this._sourceEditor.setDecorations(MarieSimulatorPanel._decorationType, [range]);
      this._sourceEditor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } else {
      this._sourceEditor.setDecorations(MarieSimulatorPanel._decorationType, []);
    }
  }

  private sendStateToWebview(message?: string, breakpointHit = false) {
    this._panel.webview.postMessage({
      command: "updateState",
      state: this._engine.getState(message),
      breakpointHit,
      sourceOutdated: this._sourceOutdated,
      assemblyErrors: this._assemblyResult?.errors.length ?? 0,
    });
  }

  private isBlocked(): boolean {
    return this._sourceOutdated || (this._assemblyResult?.errors.length ?? 0) > 0;
  }

  public dispose() {
    MarieSimulatorPanel.currentPanel = undefined;
    if (this._sourceEditor) {
      this._sourceEditor.setDecorations(MarieSimulatorPanel._decorationType, []);
      this._sourceEditor.setDecorations(MarieSimulatorPanel._breakpointDecoration, []);
    }
    this._panel.dispose();
    while (this._disposables.length) {
      const x = this._disposables.pop();
      if (x) x.dispose();
    }
  }
}
