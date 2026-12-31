// File Explorer, Path Bar, Search & Replace, Command History, Extensions, and Integrations sidebar.
const explorer = {
  // Static Explorer chrome
  'explorer.parentFolder': '親フォルダー',
  'explorer.folder': 'フォルダー',
  'explorer.goToFolderInTerminal': 'ターミナルでこのフォルダーに移動',
  'explorer.followTerminalFolder': 'ターミナルフォルダーを追跡',
  'explorer.files': 'ファイル',

  // Sidebar view titles
  'explorer.view.explorer': 'エクスプローラー',
  'explorer.view.search': '検索',
  'explorer.view.history': 'コマンド履歴',
  'explorer.view.extensions': '拡張機能',
  'explorer.view.integrations': '連携',

  // Explorer header actions
  'explorer.action.newFile': '新しいファイル',
  'explorer.action.newFolder': '新しいフォルダー',
  'explorer.action.refreshExplorer': 'エクスプローラーを更新',
  'explorer.action.collapseFolders': 'フォルダーを折りたたむ',
  'explorer.action.openFolder': 'フォルダーを開く…',

  // OS file manager reveal labels
  'explorer.revealInFinder': 'Finder で表示',
  'explorer.revealInFileExplorer': 'エクスプローラーで表示',
  'explorer.showInFileManager': 'ファイルマネージャーで表示',

  // Path Bar
  'explorer.pathbar.goIntoFolder': 'フォルダーに入る',
  'explorer.pathbar.openNewTerminalHere': 'ここで新しいターミナルを開く',
  'explorer.pathbar.editPath': 'パスを編集',
  'explorer.pathbar.folderPath': 'フォルダーパス',
  'explorer.pathbar.folderNotFound': 'フォルダーが見つかりません',
  'explorer.pathbar.couldNotOpenFolder': 'フォルダーを開けませんでした',

  // File Tree context menu
  'explorer.menu.openAsWorkspaceRoot': 'ワークスペースルートとして開く',
  'explorer.menu.openInIde': '{name} で開く',
  'explorer.menu.openInEllipsis': 'アプリで開く…',
  'explorer.menu.compareWithGitHead': 'Git HEAD と比較',
  'explorer.menu.parentFolder': '親フォルダー',
  'explorer.menu.goToFolderInTerminal': 'ターミナルでこのフォルダーに移動',
  'explorer.menu.openInIntegratedTerminal': '統合ターミナルで開く',
  'explorer.menu.runClaudeCodeHere': 'ここで Claude Code を実行',
  'explorer.menu.runCodexHere': 'ここで Codex を実行',
  'explorer.menu.newFile': '新しいファイル…',
  'explorer.menu.newFolder': '新しいフォルダー…',
  'explorer.menu.insertPathInTerminal': 'ターミナルにパスを挿入',
  'explorer.menu.copyPath': 'パスをコピー',
  'explorer.menu.copyRelativePath': '相対パスをコピー',
  'explorer.menu.rename': '名前の変更…',
  'explorer.menu.moveToRecycleBin': 'ゴミ箱に移動',
  'explorer.menu.moveToTrash': 'ゴミ箱に移動',
  'explorer.menu.deletePermanently': '完全に削除',
  'explorer.menu.openFiles': {
    other: '{count} 個のファイルを開く'
  },
  'explorer.menu.insertPathsInTerminal': {
    other: '{count} 件のパスをターミナルに挿入'
  },
  'explorer.menu.copyPaths': 'パスをコピー',
  'explorer.menu.copyRelativePaths': '相対パスをコピー',
  'explorer.menu.stageSelected': '選択項目をステージ',
  'explorer.menu.unstageSelected': '選択項目のステージを解除',
  'explorer.menu.moveItemsToRecycleBin': {
    other: '{count} 個の項目をゴミ箱に移動'
  },
  'explorer.menu.moveItemsToTrash': {
    other: '{count} 個の項目をゴミ箱に移動'
  },
  'explorer.menu.deleteItemsPermanently': {
    other: '{count} 個の項目を完全に削除'
  },

  // File Tree drag/drop, inline editing, tooltips, and status
  'explorer.tree.couldNotListFolder': 'フォルダーの内容を読み込めませんでした',
  'explorer.tree.couldNotCopy': '{name} をコピーできませんでした',
  'explorer.tree.couldNotMove': '{name} を移動できませんでした',
  'explorer.tree.cannotCopyIntoSelf': 'フォルダーを自身の中にコピーすることはできません',
  'explorer.tree.copiedOne': '{name} をコピーしました',
  'explorer.tree.copiedItems': {
    other: '{count} 個の項目をコピーしました'
  },
  'explorer.tree.movedOne': '{name} を移動しました',
  'explorer.tree.movedItems': {
    other: '{count} 個の項目を移動しました'
  },
  'explorer.tree.dragInsertInTerminal': 'ターミナルに挿入',
  'explorer.tree.dragInsertPaths': {
    other: '{count} 件のパスをターミナルに挿入'
  },
  'explorer.tree.dragOpenInEditor': 'エディターで開く',
  'explorer.tree.dragOpenFiles': {
    other: '{count} 個のファイルをエディターで開く'
  },
  'explorer.tree.dragCopyTo': '{target} にコピー',
  'explorer.tree.dragMoveTo': '{target} に移動',
  'explorer.tree.couldNotStartDrag': 'ドラッグを開始できませんでした',
  'explorer.tree.itemCount': {
    other: '{count} 項目'
  },
  'explorer.tree.symlinkTooltip': '{path} (リンク)',
  'explorer.tree.itemHiddenTitle': '項目はファイルツリーで非表示になっています',
  'explorer.tree.itemHiddenDetail': 'ドットファイルがオフのため、{name} は非表示です。',
  'explorer.tree.showHidden': '隠しファイルを表示',
  'explorer.tree.moreItems': '他 {count} 件',
  'explorer.tree.customIde': 'カスタム IDE',
  'explorer.tree.invalidName': '無効な名前',
  'explorer.tree.invalidNameDetail': '名前にパス区切り文字を含めることはできません。',
  'explorer.tree.couldNotCreateFile': 'ファイルを作成できませんでした',
  'explorer.tree.couldNotCreateFolder': 'フォルダーを作成できませんでした',
  'explorer.tree.fileNamePlaceholder': 'ファイル名',
  'explorer.tree.folderNamePlaceholder': 'フォルダー名',
  'explorer.tree.newFileNameLabel': '新しいファイル名',
  'explorer.tree.newFolderNameLabel': '新しいフォルダー名',
  'explorer.tree.renameLabel': '{name} の名前を変更',
  'explorer.tree.couldNotRename': '{name} の名前を変更できませんでした',

  // File Tree confirmations and toasts
  'explorer.confirm.discardFileDetail': 'このファイルのステージされていない変更は破棄され、Git から復元されます。',
  'explorer.confirm.moveToRecycleBinTitle': '「{name}」をゴミ箱に移動しますか？',
  'explorer.confirm.moveToTrashTitle': '「{name}」をゴミ箱に移動しますか？',
  'explorer.confirm.moveFolderToRecycleBinDetail': 'このフォルダーと中身のすべてがゴミ箱に移動されます。',
  'explorer.confirm.moveFolderToTrashDetail': 'このフォルダーと中身のすべてがゴミ箱に移動されます。',
  'explorer.confirm.moveFileToRecycleBinDetail': 'ゴミ箱から復元できます。',
  'explorer.confirm.moveFileToTrashDetail': 'ゴミ箱から復元できます。',
  'explorer.confirm.moveItemsToRecycleBinTitle': {
    other: '{count} 個の項目をゴミ箱に移動しますか？'
  },
  'explorer.confirm.moveItemsToTrashTitle': {
    other: '{count} 個の項目をゴミ箱に移動しますか？'
  },
  'explorer.confirm.deletePermanentTitle': '「{name}」を完全に削除しますか？この操作は元に戻せません。',
  'explorer.confirm.deletePermanentFolderDetail': 'このフォルダーと中身のすべてがディスクから完全に削除されます。\n{path}',
  'explorer.confirm.deletePermanentFileDetail': 'このファイルはディスクから完全に削除されます。\n{path}',
  'explorer.confirm.deletePermanentMultiTitle': {
    other: '{count} 個の項目を完全に削除しますか？この操作は元に戻せません。'
  },
  'explorer.confirm.deletePermanentMultiDetail': 'これらの項目はディスクから完全に削除されます。',
  'explorer.toast.copiedPath': 'パスをコピーしました: {path}',
  'explorer.toast.copiedRelativePath': '相対パスをコピーしました: {path}',
  'explorer.toast.copiedPaths': {
    other: '{count} 件のパスをコピーしました'
  },
  'explorer.toast.copiedRelativePaths': {
    other: '{count} 件の相対パスをコピーしました'
  },
  'explorer.toast.stagedFile': '{name} をステージしました',
  'explorer.toast.unstagedFile': '{name} のステージを解除しました',
  'explorer.toast.stagedFiles': {
    other: '{count} 個のファイルをステージしました'
  },
  'explorer.toast.unstagedFiles': {
    other: '{count} 個のファイルのステージを解除しました'
  },
  'explorer.toast.couldNotStageSelected': '選択したファイルをステージできませんでした',
  'explorer.toast.couldNotUnstageSelected': '選択したファイルのステージを解除できませんでした',
  'explorer.toast.movedToRecycleBin': '{name} をゴミ箱に移動しました',
  'explorer.toast.movedToTrash': '{name} をゴミ箱に移動しました',
  'explorer.toast.movedItemsToRecycleBin': {
    other: '{count} 個の項目をゴミ箱に移動しました'
  },
  'explorer.toast.movedItemsToTrash': {
    other: '{count} 個の項目をゴミ箱に移動しました'
  },
  'explorer.toast.couldNotDelete': '{name} を削除できませんでした',
  'explorer.toast.couldNotDeletePermanent': '{name} を完全に削除できませんでした',

  // Search & Replace sidebar
  'explorer.search.refresh': '検索を更新',
  'explorer.search.clearResults': '検索結果をクリア',
  'explorer.search.collapseAll': 'すべて折りたたむ',
  'explorer.search.toggleReplace': '置換を切り替え',
  'explorer.search.matchCase': '大文字と小文字を区別',
  'explorer.search.matchWholeWord': '単語単位で検索',
  'explorer.search.useRegex': '正規表現を使用',
  'explorer.search.replace': '置換',
  'explorer.search.replaceAll': 'すべて置換',
  'explorer.search.toggleDetails': '検索の詳細を切り替え',
  'explorer.search.toggleDetailsTitle': '検索の詳細を切り替え (含める / 除外するファイル)',
  'explorer.search.filesToInclude': '含めるファイル',
  'explorer.search.includePlaceholder': '例: *.ts, src/**',
  'explorer.search.filesToExclude': '除外するファイル',
  'explorer.search.excludePlaceholder': '例: dist/**, *.lock',
  'explorer.search.searching': '検索中…',
  'explorer.search.noResults': '結果が見つかりません',
  'explorer.search.occurrenceCount': {
    other: '{count} 件'
  },
  'explorer.search.resultCount': {
    other: '{count} 件の結果'
  },
  'explorer.search.resultCountTruncated': {
    other: '{count}+ 件の結果'
  },
  'explorer.search.fileCount': {
    other: '{count} ファイル'
  },
  'explorer.search.resultsSummary': '{files} 中 {results}',
  'explorer.search.replaceConfirmTitle': '{files} の {matches} を置換しますか？',
  'explorer.search.replaceConfirmDetail': '「{query}」を「{replacement}」に置換します。',
  'explorer.search.replaceDone': '{files} の {matches} を置換しました。',
  'explorer.search.replaceFailed': '置換に失敗しました',

  // Command History sidebar & dialog
  'explorer.history.refresh': '履歴を更新',
  'explorer.history.clear': 'コマンド履歴をクリア',
  'explorer.history.filterPlaceholder': 'コマンドをフィルター…',
  'explorer.history.searchPlaceholder': 'コマンドと出力を検索…',
  'explorer.history.clearFilter': 'フィルターをクリア',
  'explorer.history.scopeLabel': '履歴スコープ',
  'explorer.history.scopeAll': 'すべて',
  'explorer.history.scopeAllFolders': 'すべてのフォルダー',
  'explorer.history.scopeWorkspace': 'ワークスペース',
  'explorer.history.scopeFolder': 'フォルダー',
  'explorer.history.scopeTerminal': 'ターミナル',
  'explorer.history.recorded': '記録済み',
  'explorer.history.recordedTitle': '記録されたコマンドのみ',
  'explorer.history.recordedDialogTitle': 'Byndery が記録したコマンドのみ表示 (インポートされたシェル履歴を非表示)',
  'explorer.history.failed': '失敗',
  'explorer.history.failedTitle': '終了コードが 0 以外のみ',
  'explorer.history.failedDialogTitle': '失敗したコマンドのみ表示 ({key})',
  'explorer.history.listLabel': 'コマンド履歴',
  'explorer.history.matchingCommands': '一致するコマンド',
  'explorer.history.clearConfirmTitle': 'コマンド履歴をクリアしますか？',
  'explorer.history.clearConfirmDetail': '記録されたすべてのコマンドとキャプチャされた出力が削除されます。',
  'explorer.history.clearConfirmButton': '履歴をクリア',
  'explorer.history.cleared': 'コマンド履歴をクリアしました。',
  'explorer.history.loadError': 'コマンド履歴を読み込めませんでした。',
  'explorer.history.searchFailed': 'コマンド履歴を検索できませんでした',
  'explorer.history.emptyFailed': '失敗したコマンドはありません。',
  'explorer.history.emptyRecorded': '記録されたコマンドはありません。',
  'explorer.history.emptyMatching': '一致するコマンドはありません。',
  'explorer.history.emptyDefault': 'コマンドはまだ記録されていません。',
  'explorer.history.bucketToday': '今日',
  'explorer.history.bucketYesterday': '昨日',
  'explorer.history.bucketEarlier': 'それ以前',
  'explorer.history.bucketImported': 'インポート済み',
  'explorer.history.exitTag': '終了 {code}',
  'explorer.history.exitCodeTitle': '終了コード {code}',
  'explorer.history.exitTooltip': '終了 {code}',
  'explorer.history.importedTag': 'インポート',
  'explorer.history.justNow': 'たった今',
  'explorer.history.run': '実行',
  'explorer.history.runCommand': 'コマンドを実行',
  'explorer.history.copyCommand': 'コマンドをコピー',
  'explorer.history.inspect': '調査',
  'explorer.history.inspectOutput': 'コマンド出力を確認',
  'explorer.history.runInTerminal': 'ターミナルで実行',
  'explorer.history.pasteToTerminal': 'ターミナルに貼り付け',
  'explorer.history.copyCommandTitle': 'コマンドをコピー',
  'explorer.history.copyOutputTitle': '出力をコピー',
  'explorer.history.openDetails': '詳細を開く',
  'explorer.history.copiedCommand': 'コマンドをコピーしました',
  'explorer.history.copiedOutput': '出力をコピーしました',
  'explorer.history.noOutputAvailable': 'キャプチャされた出力がありません',
  'explorer.history.deleted': '履歴からコマンドを削除しました',
  'explorer.history.deleteFailed': 'コマンドを削除できませんでした',
  'explorer.history.removeFailed': 'コマンドを取り除けませんでした',
  'explorer.history.copyCmdShort': 'コマンドコピー',
  'explorer.history.copyCmdTooltip': 'コマンドをクリップボードにコピー',
  'explorer.history.copyOutputShort': '出力コピー',
  'explorer.history.copyOutputTooltip': 'コマンド出力をクリップボードにコピー',
  'explorer.history.outputTruncatedBanner': 'コマンド履歴のサイズ上限に合わせて出力が切り詰められました。',
  'explorer.history.outputPruned': '履歴のサイズ上限内に収めるため出力が削除されました。',
  'explorer.history.noOutputCaptured': 'キャプチャされた出力はありません。',
  'explorer.history.importedNoOutputWithShell': '{shell} の履歴からインポートされました。外部の履歴ファイルには出力や作業ディレクトリが含まれません。',
  'explorer.history.importedNoOutput': 'シェル履歴からインポートされました。外部の履歴ファイルには出力や作業ディレクトリが含まれません。',
  'explorer.history.loadingOutput': '出力を読み込み中…',
  'explorer.history.importedNoOutputTooltip': 'インポートされたシェル履歴にはコマンド出力が含まれません',
  'explorer.history.noOutputToCopyTooltip': 'コピーできるキャプチャ済み出力がありません',
  'explorer.history.editAtPrompt': 'プロンプトで編集',
  'explorer.history.footerScope': 'スコープ',
  'explorer.history.forget': '削除',

  // Extensions sidebar
  'explorer.extensions.refresh': '拡張機能を更新',
  'explorer.extensions.mirrorsAndSources': '拡張機能のミラーとソース…',
  'explorer.extensions.searchPlaceholder': '拡張機能を検索…',
  'explorer.extensions.clearSearch': '検索をクリア',
  'explorer.extensions.categoryAll': 'すべて',
  'explorer.extensions.categoryLanguages': '言語',
  'explorer.extensions.categoryOffice': 'Office',
  'explorer.extensions.categoryShells': 'シェル',
  'explorer.extensions.categoryFonts': 'フォント',
  'explorer.extensions.categoryTools': 'ツール',
  'explorer.extensions.refreshed': '拡張機能を更新しました。',
  'explorer.extensions.refreshFailed': '拡張機能を更新できませんでした。',
  'explorer.extensions.installed': 'インストール済み',
  'explorer.extensions.available': '利用可能',
  'explorer.extensions.emptyMatching': '一致する拡張機能はありません。',
  'explorer.extensions.emptyNone': 'なし。',
  'explorer.extensions.otherOs': '他の OS',
  'explorer.extensions.update': '更新',
  'explorer.extensions.setup': 'セットアップ',
  'explorer.extensions.lspMissingTitle': 'PATH 上に言語サーバーバイナリが見つかりません',
  'explorer.extensions.manage': '拡張機能を管理',
  'explorer.extensions.manageNamed': '{name} を管理',
  'explorer.extensions.openDetails': '拡張機能の詳細を開く',
  'explorer.extensions.updateToVersion': 'v{version} に更新',
  'explorer.extensions.copyId': '拡張機能 ID をコピー',
  'explorer.extensions.uninstallConfirmTitle': '「{name}」をアンインストールしますか？',
  'explorer.extensions.uninstallConfirmDetail': 'インストールされた拡張機能ファイルはディスクから削除されます。',
  'explorer.extensions.uninstalled': '「{name}」をアンインストールしました。',
  'explorer.extensions.uninstallFailed': 'アンインストールに失敗しました',
  'explorer.extensions.copiedId': '拡張機能 ID をコピーしました: {id}',
  'explorer.extensions.thirdPartyLicense': 'サードパーティライセンス',
  'explorer.extensions.licenseConfirmTitle': '{name} ({license}) をインストールしますか？',
  'explorer.extensions.licenseConfirmDetail': '{name} は {license} の下で配布されています。ローカルデータディレクトリにオプションの独立した拡張機能としてインストールされます。',
  'explorer.extensions.acceptAndInstall': '同意してインストール',
  'explorer.extensions.repaired': '「{name}」を修復しました。',
  'explorer.extensions.installedToast': '「{name}」をインストールしました。',
  'explorer.extensions.operationFailed': '拡張機能の操作に失敗しました',
  'explorer.extensions.metaLsp': 'LSP',
  'explorer.extensions.metaRunning': '実行中',
  'explorer.extensions.metaReady': '準備完了',
  'explorer.extensions.metaBinaryNeeded': 'バイナリが必要',
  'explorer.extensions.metaInstant': '即時',
  'explorer.extensions.metaGrammars': '文法',
  'explorer.extensions.metaLangs': {
    other: '{count} 言語'
  },
  'explorer.extensions.metaOffline': 'オフライン',
  'explorer.extensions.metaCli': 'CLI',
  'explorer.extensions.metaFont': 'フォント',
  'explorer.extensions.metaFontWeights': {
    other: '{count} ウェイト'
  },
  'explorer.extensions.metaPrompt': 'プロンプト',
  'explorer.extensions.metaShell': 'シェル',
  'explorer.extensions.metaThirdParty': 'サードパーティ',

  // Integrations sidebar
  'explorer.integrations.refresh': '連携を更新',
  'explorer.integrations.openSettings': '連携設定を開く',
  'explorer.integrations.refreshed': '連携情報を更新しました。',
  'explorer.integrations.refreshFailed': '連携情報を更新できませんでした',
  'explorer.integrations.agentBridges': 'エージェントブリッジ',
  'explorer.integrations.clientConfigs': 'クライアント設定',
  'explorer.integrations.systemIntegration': 'システム統合',
  'explorer.integrations.statusOff': 'オフ',
  'explorer.integrations.statusStarting': '起動中',
  'explorer.integrations.claudeCodeIde': 'Claude Code IDE',
  'explorer.integrations.claudeLiveTip': '127.0.0.1:{port} ({count} 件接続)',
  'explorer.integrations.claudeBridgeTip': 'Claude Code IDE ブリッジ',
  'explorer.integrations.copyEndpoint': 'エンドポイントをコピー',
  'explorer.integrations.copiedClaudeEndpoint': 'Claude ブリッジのエンドポイントをコピーしました',
  'explorer.integrations.mcpServer': 'MCP サーバー',
  'explorer.integrations.mcpServerTip': 'ローカル Streamable HTTP MCP サーバー',
  'explorer.integrations.copyEndpointAndToken': 'エンドポイントとトークンをコピー',
  'explorer.integrations.copiedMcpEndpointAndToken': 'MCP エンドポイントとトークンをコピーしました',
  'explorer.integrations.copiedMcpEndpoint': 'MCP エンドポイントをコピーしました',
  'explorer.integrations.waitingForMcp': 'MCP エンドポイントを待機中…',
  'explorer.integrations.enableMcpForConfigs': '設定をコピーするには MCP サーバーを有効にしてください。',
  'explorer.integrations.copyConfiguration': '設定をコピー',
  'explorer.integrations.copyClientConfig': '{name} の設定をコピー',
  'explorer.integrations.copiedClientConfig': '{name} の設定をコピーしました',
  'explorer.integrations.cliOnPath': 'PATH 上の CLI',
  'explorer.integrations.notFound': '未検出',
  'explorer.integrations.checkingCli': 'CLI ステータスを確認中',
  'explorer.integrations.cliRegistered': 'byndery-cli は PATH に登録されています',
  'explorer.integrations.cliNotOnPath': 'byndery-cli は PATH に登録されていません',
  'explorer.integrations.explorerContextMenu': 'エクスプローラーのコンテキストメニュー',
  'explorer.integrations.explorerContextMenuTip': 'エクスプローラーにフォルダーメニューを登録',
  'explorer.integrations.explorerFileMenu': 'エクスプローラーのファイルメニュー',
  'explorer.integrations.explorerFileMenuTip': 'エクスプローラーにファイルメニューを登録',
  'explorer.integrations.gitBashForClaude': 'Claude 用 Git Bash',
  'explorer.integrations.gitBashForClaudeTip': 'CLAUDE_CODE_GIT_BASH_PATH をエクスポート',
  'explorer.integrations.binariesOnUserPath': 'ユーザー PATH のバイナリ',
  'explorer.integrations.binariesOnUserPathTip': '拡張機能バイナリを Windows ユーザー PATH に追加',
  'explorer.integrations.binariesOnTerminalPath': 'ターミナル PATH のバイナリ',
  'explorer.integrations.binariesOnTerminalPathTip': '拡張機能バイナリを統合ターミナル PATH に追加',
  'explorer.integrations.externalIde': '外部 IDE',
  'explorer.integrations.ideAuto': '自動',
  'explorer.integrations.ideAutoNamed': '自動 ({name})',
  'explorer.integrations.ideMissing': '{name} (見つかりません)',
  'explorer.integrations.ideCustom': 'カスタム',
  'explorer.integrations.openInExternalIde': 'アクティブなファイルを外部 IDE で開く',
  'explorer.integrations.languageServers': '言語サーバー',
  'explorer.integrations.lspActiveCount': '{count} 件稼働中',
  'explorer.integrations.lspReadyCount': '{count} 件準備完了',
  'explorer.integrations.lspMissingCount': '{count} 件未検出',
  'explorer.integrations.lspSummaryTip': '稼働中 {active} 件、利用可能 {available} 件',
  'explorer.integrations.lspStateActive': '稼働中',
  'explorer.integrations.lspStateReady': '準備完了',
  'explorer.integrations.lspStateMissing': '未検出'
} as const

export default explorer
