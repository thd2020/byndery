// 파일 탐색기, 경로 표시줄, 검색 및 바꾸기, 명령 기록, 확장 및 통합 사이드바.
const explorer = {
  // 정적 탐색기 UI
  'explorer.parentFolder': '상위 폴더',
  'explorer.folder': '폴더',
  'explorer.goToFolderInTerminal': '터미널에서 폴더로 이동',
  'explorer.followTerminalFolder': '터미널 폴더 따라가기',
  'explorer.files': '파일',

  // 사이드바 보기 제목
  'explorer.view.explorer': '탐색기',
  'explorer.view.search': '검색',
  'explorer.view.history': '명령 기록',
  'explorer.view.extensions': '확장',
  'explorer.view.integrations': '통합',

  // 탐색기 헤더 작업
  'explorer.action.newFile': '새 파일',
  'explorer.action.newFolder': '새 폴더',
  'explorer.action.refreshExplorer': '탐색기 새로 고침',
  'explorer.action.collapseFolders': '폴더 모두 축소',
  'explorer.action.openFolder': '폴더 열기…',

  // OS 파일 관리자 표시 레이블
  'explorer.revealInFinder': 'Finder에서 보기',
  'explorer.revealInFileExplorer': '파일 탐색기에서 보기',
  'explorer.showInFileManager': '파일 관리자에서 보기',

  // 경로 표시줄
  'explorer.pathbar.goIntoFolder': '폴더로 들어가기',
  'explorer.pathbar.openNewTerminalHere': '여기서 새 터미널 열기',
  'explorer.pathbar.editPath': '경로 편집',
  'explorer.pathbar.folderPath': '폴더 경로',
  'explorer.pathbar.folderNotFound': '폴더를 찾을 수 없습니다',
  'explorer.pathbar.couldNotOpenFolder': '폴더를 열 수 없습니다',

  // 파일 트리 컨텍스트 메뉴
  'explorer.menu.openAsWorkspaceRoot': '작업 영역 루트로 열기',
  'explorer.menu.openInIde': '{name}에서 열기',
  'explorer.menu.openInEllipsis': '다음에서 열기…',
  'explorer.menu.compareWithGitHead': 'Git HEAD와 비교',
  'explorer.menu.parentFolder': '상위 폴더',
  'explorer.menu.goToFolderInTerminal': '터미널에서 폴더로 이동',
  'explorer.menu.openInIntegratedTerminal': '통합 터미널에서 열기',
  'explorer.menu.runClaudeCodeHere': '여기서 Claude Code 실행',
  'explorer.menu.runCodexHere': '여기서 Codex 실행',
  'explorer.menu.newFile': '새 파일…',
  'explorer.menu.newFolder': '새 폴더…',
  'explorer.menu.insertPathInTerminal': '터미널에 경로 삽입',
  'explorer.menu.copyPath': '경로 복사',
  'explorer.menu.copyRelativePath': '상대 경로 복사',
  'explorer.menu.rename': '이름 바꾸기…',
  'explorer.menu.moveToRecycleBin': '휴지통으로 이동',
  'explorer.menu.moveToTrash': '휴지통으로 이동',
  'explorer.menu.deletePermanently': '영구 삭제',
  'explorer.menu.openFiles': {
    other: '파일 {count}개 열기'
  },
  'explorer.menu.insertPathsInTerminal': {
    other: '터미널에 경로 {count}개 삽입'
  },
  'explorer.menu.copyPaths': '경로 복사',
  'explorer.menu.copyRelativePaths': '상대 경로 복사',
  'explorer.menu.stageSelected': '선택 항목 스테이징',
  'explorer.menu.unstageSelected': '선택 항목 스테이징 취소',
  'explorer.menu.moveItemsToRecycleBin': {
    other: '항목 {count}개를 휴지통으로 이동'
  },
  'explorer.menu.moveItemsToTrash': {
    other: '항목 {count}개를 휴지통으로 이동'
  },
  'explorer.menu.deleteItemsPermanently': {
    other: '항목 {count}개 영구 삭제'
  },

  // 파일 트리 끌어서 놓기, 인라인 편집, 도구 설명 및 상태
  'explorer.tree.couldNotListFolder': '폴더 목록을 불러올 수 없습니다',
  'explorer.tree.couldNotCopy': '{name} 항목을 복사할 수 없습니다',
  'explorer.tree.couldNotMove': '{name} 항목을 이동할 수 없습니다',
  'explorer.tree.cannotCopyIntoSelf': '폴더를 자기 자신 안으로 복사할 수 없습니다',
  'explorer.tree.copiedOne': '{name} 항목을 복사했습니다',
  'explorer.tree.copiedItems': {
    other: '항목 {count}개를 복사했습니다'
  },
  'explorer.tree.movedOne': '{name} 항목을 이동했습니다',
  'explorer.tree.movedItems': {
    other: '항목 {count}개를 이동했습니다'
  },
  'explorer.tree.dragInsertInTerminal': '터미널에 삽입',
  'explorer.tree.dragInsertPaths': {
    other: '터미널에 경로 {count}개 삽입'
  },
  'explorer.tree.dragOpenInEditor': '편집기에서 열기',
  'explorer.tree.dragOpenFiles': {
    other: '편집기에서 파일 {count}개 열기'
  },
  'explorer.tree.dragCopyTo': '{target}(으)로 복사',
  'explorer.tree.dragMoveTo': '{target}(으)로 이동',
  'explorer.tree.couldNotStartDrag': '끌기를 시작할 수 없습니다',
  'explorer.tree.itemCount': {
    other: '항목 {count}개'
  },
  'explorer.tree.symlinkTooltip': '{path} (링크)',
  'explorer.tree.itemHiddenTitle': '항목이 파일 트리에서 숨겨져 있습니다',
  'explorer.tree.itemHiddenDetail': '숨김 파일 표시가 꺼져 있어 {name} 항목이 숨겨져 있습니다.',
  'explorer.tree.showHidden': '숨김 항목 표시',
  'explorer.tree.moreItems': '외 {count}개',
  'explorer.tree.customIde': '사용자 지정 IDE',
  'explorer.tree.invalidName': '잘못된 이름',
  'explorer.tree.invalidNameDetail': '이름에는 경로 구분 기호를 포함할 수 없습니다.',
  'explorer.tree.couldNotCreateFile': '파일을 만들 수 없습니다',
  'explorer.tree.couldNotCreateFolder': '폴더를 만들 수 없습니다',
  'explorer.tree.fileNamePlaceholder': '파일 이름',
  'explorer.tree.folderNamePlaceholder': '폴더 이름',
  'explorer.tree.newFileNameLabel': '새 파일 이름',
  'explorer.tree.newFolderNameLabel': '새 폴더 이름',
  'explorer.tree.renameLabel': '{name} 이름 바꾸기',
  'explorer.tree.couldNotRename': '{name}의 이름을 바꿀 수 없습니다',

  // 파일 트리 확인 창 및 토스트
  'explorer.confirm.discardFileDetail': '이 파일의 스테이징되지 않은 변경 내용이 취소되고 Git에서 복원됩니다.',
  'explorer.confirm.moveToRecycleBinTitle': '"{name}" 항목을 휴지통으로 이동하시겠습니까?',
  'explorer.confirm.moveToTrashTitle': '"{name}" 항목을 휴지통으로 이동하시겠습니까?',
  'explorer.confirm.moveFolderToRecycleBinDetail': '이 폴더와 안에 있는 모든 항목이 휴지통으로 이동됩니다.',
  'explorer.confirm.moveFolderToTrashDetail': '이 폴더와 안에 있는 모든 항목이 휴지통으로 이동됩니다.',
  'explorer.confirm.moveFileToRecycleBinDetail': '휴지통에서 복원할 수 있습니다.',
  'explorer.confirm.moveFileToTrashDetail': '휴지통에서 복원할 수 있습니다.',
  'explorer.confirm.moveItemsToRecycleBinTitle': {
    other: '항목 {count}개를 휴지통으로 이동하시겠습니까?'
  },
  'explorer.confirm.moveItemsToTrashTitle': {
    other: '항목 {count}개를 휴지통으로 이동하시겠습니까?'
  },
  'explorer.confirm.deletePermanentTitle': '"{name}" 항목을 영구 삭제하시겠습니까? 이 작업은 취소할 수 없습니다.',
  'explorer.confirm.deletePermanentFolderDetail': '이 폴더와 모든 내용이 디스크에서 영구적으로 제거됩니다.\n{path}',
  'explorer.confirm.deletePermanentFileDetail': '이 파일이 디스크에서 영구적으로 제거됩니다.\n{path}',
  'explorer.confirm.deletePermanentMultiTitle': {
    other: '항목 {count}개를 영구 삭제하시겠습니까? 이 작업은 취소할 수 없습니다.'
  },
  'explorer.confirm.deletePermanentMultiDetail': '이 항목들은 디스크에서 영구적으로 제거됩니다.',
  'explorer.toast.copiedPath': '경로를 복사했습니다: {path}',
  'explorer.toast.copiedRelativePath': '상대 경로를 복사했습니다: {path}',
  'explorer.toast.copiedPaths': {
    other: '경로 {count}개를 복사했습니다'
  },
  'explorer.toast.copiedRelativePaths': {
    other: '상대 경로 {count}개를 복사했습니다'
  },
  'explorer.toast.stagedFile': '{name} 파일을 스테이징했습니다',
  'explorer.toast.unstagedFile': '{name} 파일의 스테이징을 취소했습니다',
  'explorer.toast.stagedFiles': {
    other: '파일 {count}개를 스테이징했습니다'
  },
  'explorer.toast.unstagedFiles': {
    other: '파일 {count}개의 스테이징을 취소했습니다'
  },
  'explorer.toast.couldNotStageSelected': '선택한 파일을 스테이징할 수 없습니다',
  'explorer.toast.couldNotUnstageSelected': '선택한 파일의 스테이징을 취소할 수 없습니다',
  'explorer.toast.movedToRecycleBin': '{name} 항목을 휴지통으로 이동했습니다',
  'explorer.toast.movedToTrash': '{name} 항목을 휴지통으로 이동했습니다',
  'explorer.toast.movedItemsToRecycleBin': {
    other: '항목 {count}개를 휴지통으로 이동했습니다'
  },
  'explorer.toast.movedItemsToTrash': {
    other: '항목 {count}개를 휴지통으로 이동했습니다'
  },
  'explorer.toast.couldNotDelete': '{name} 항목을 삭제할 수 없습니다',
  'explorer.toast.couldNotDeletePermanent': '{name} 항목을 영구 삭제할 수 없습니다',

  // 검색 및 바꾸기 사이드바
  'explorer.search.refresh': '검색 새로 고침',
  'explorer.search.clearResults': '검색 결과 지우기',
  'explorer.search.collapseAll': '모두 축소',
  'explorer.search.toggleReplace': '바꾸기 전환',
  'explorer.search.matchCase': '대/소문자 구분',
  'explorer.search.matchWholeWord': '단어 단위로',
  'explorer.search.useRegex': '정규식 사용',
  'explorer.search.replace': '바꾸기',
  'explorer.search.replaceAll': '모두 바꾸기',
  'explorer.search.toggleDetails': '검색 세부 정보 전환',
  'explorer.search.toggleDetailsTitle': '검색 세부 정보 전환 (포함 / 제외 파일)',
  'explorer.search.filesToInclude': '포함할 파일',
  'explorer.search.includePlaceholder': '예: *.ts, src/**',
  'explorer.search.filesToExclude': '제외할 파일',
  'explorer.search.excludePlaceholder': '예: dist/**, *.lock',
  'explorer.search.searching': '검색 중…',
  'explorer.search.noResults': '결과를 찾을 수 없습니다',
  'explorer.search.occurrenceCount': {
    other: '{count}개 항목'
  },
  'explorer.search.resultCount': {
    other: '결과 {count}개'
  },
  'explorer.search.resultCountTruncated': {
    other: '결과 {count}+개'
  },
  'explorer.search.fileCount': {
    other: '파일 {count}개'
  },
  'explorer.search.resultsSummary': '{files}에서 {results}',
  'explorer.search.replaceConfirmTitle': '{files}의 {matches}을(를) 바꾸시겠습니까?',
  'explorer.search.replaceConfirmDetail': '"{query}"을(를) "{replacement}"(으)로 바꿉니다.',
  'explorer.search.replaceDone': '{files}에서 {matches}을(를) 바꿨습니다.',
  'explorer.search.replaceFailed': '바꾸기 실패',

  // 명령 기록 사이드바 및 대화 상자
  'explorer.history.refresh': '기록 새로 고침',
  'explorer.history.clear': '명령 기록 지우기',
  'explorer.history.filterPlaceholder': '명령 필터링…',
  'explorer.history.searchPlaceholder': '명령 및 출력 검색…',
  'explorer.history.clearFilter': '필터 지우기',
  'explorer.history.scopeLabel': '기록 범위',
  'explorer.history.scopeAll': '모두',
  'explorer.history.scopeAllFolders': '모든 폴더',
  'explorer.history.scopeWorkspace': '작업 영역',
  'explorer.history.scopeFolder': '폴더',
  'explorer.history.scopeTerminal': '터미널',
  'explorer.history.recorded': '기록됨',
  'explorer.history.recordedTitle': '기록된 명령만 표시',
  'explorer.history.recordedDialogTitle': 'Byndery에서 기록된 명령만 표시 (가져온 셸 기록 숨기기)',
  'explorer.history.failed': '실패함',
  'explorer.history.failedTitle': '0이 아닌 종료 코드만 표시',
  'explorer.history.failedDialogTitle': '실패한 명령만 표시 ({key})',
  'explorer.history.listLabel': '명령 기록',
  'explorer.history.matchingCommands': '일치하는 명령',
  'explorer.history.clearConfirmTitle': '명령 기록을 지우시겠습니까?',
  'explorer.history.clearConfirmDetail': '기록된 모든 명령과 캡처된 출력이 삭제됩니다.',
  'explorer.history.clearConfirmButton': '기록 지우기',
  'explorer.history.cleared': '명령 기록을 지웠습니다.',
  'explorer.history.loadError': '명령 기록을 로드할 수 없습니다.',
  'explorer.history.searchFailed': '명령 기록을 검색할 수 없습니다',
  'explorer.history.emptyFailed': '실패한 명령이 없습니다.',
  'explorer.history.emptyRecorded': '기록된 명령이 없습니다.',
  'explorer.history.emptyMatching': '일치하는 명령이 없습니다.',
  'explorer.history.emptyDefault': '기록된 명령이 없습니다.',
  'explorer.history.bucketToday': '오늘',
  'explorer.history.bucketYesterday': '어제',
  'explorer.history.bucketEarlier': '이전',
  'explorer.history.bucketImported': '가져옴',
  'explorer.history.exitTag': '종료 {code}',
  'explorer.history.exitCodeTitle': '종료 코드 {code}',
  'explorer.history.exitTooltip': '종료 {code}',
  'explorer.history.importedTag': '가져옴',
  'explorer.history.justNow': '방금 전',
  'explorer.history.run': '실행',
  'explorer.history.runCommand': '명령 실행',
  'explorer.history.copyCommand': '명령 복사',
  'explorer.history.inspect': '검사',
  'explorer.history.inspectOutput': '명령 출력 검사',
  'explorer.history.runInTerminal': '터미널에서 실행',
  'explorer.history.pasteToTerminal': '터미널에 붙여넣기',
  'explorer.history.copyCommandTitle': '명령 복사',
  'explorer.history.copyOutputTitle': '출력 복사',
  'explorer.history.openDetails': '세부 정보 열기',
  'explorer.history.copiedCommand': '명령을 복사했습니다',
  'explorer.history.copiedOutput': '출력을 복사했습니다',
  'explorer.history.noOutputAvailable': '캡처된 출력이 없습니다',
  'explorer.history.deleted': '기록에서 명령을 삭제했습니다',
  'explorer.history.deleteFailed': '명령을 삭제할 수 없습니다',
  'explorer.history.removeFailed': '명령을 제거할 수 없습니다',
  'explorer.history.copyCmdShort': '명령 복사',
  'explorer.history.copyCmdTooltip': '명령을 클립보드에 복사',
  'explorer.history.copyOutputShort': '출력 복사',
  'explorer.history.copyOutputTooltip': '명령 출력을 클립보드에 복사',
  'explorer.history.outputTruncatedBanner': '명령 기록 크기 제한에 맞추기 위해 출력이 잘렸습니다.',
  'explorer.history.outputPruned': '기록 크기 제한을 유지하기 위해 출력이 정리되었습니다.',
  'explorer.history.noOutputCaptured': '캡처된 출력이 없습니다.',
  'explorer.history.importedNoOutputWithShell': '{shell} 기록에서 가져왔습니다. 외부 기록 파일에는 출력이나 작업 디렉터리가 포함되지 않습니다.',
  'explorer.history.importedNoOutput': '셸 기록에서 가져왔습니다. 외부 기록 파일에는 출력이나 작업 디렉터리가 포함되지 않습니다.',
  'explorer.history.loadingOutput': '출력 로드 중…',
  'explorer.history.importedNoOutputTooltip': '가져온 셸 기록에는 명령 출력이 포함되지 않습니다',
  'explorer.history.noOutputToCopyTooltip': '복사할 캡처된 출력이 없습니다',
  'explorer.history.editAtPrompt': '프롬프트에서 편집',
  'explorer.history.footerScope': '범위',
  'explorer.history.forget': '지우기',

  // 확장 사이드바
  'explorer.extensions.refresh': '확장 새로 고침',
  'explorer.extensions.mirrorsAndSources': '확장 미러 및 소스…',
  'explorer.extensions.searchPlaceholder': '확장 검색…',
  'explorer.extensions.clearSearch': '검색 지우기',
  'explorer.extensions.categoryAll': '모두',
  'explorer.extensions.categoryLanguages': '언어',
  'explorer.extensions.categoryOffice': '오피스',
  'explorer.extensions.categoryShells': '셸',
  'explorer.extensions.categoryFonts': '글꼴',
  'explorer.extensions.categoryTools': '도구',
  'explorer.extensions.refreshed': '확장 목록을 새로 고쳤습니다.',
  'explorer.extensions.refreshFailed': '확장 목록을 새로 고칠 수 없습니다.',
  'explorer.extensions.installed': '설치됨',
  'explorer.extensions.available': '사용 가능',
  'explorer.extensions.emptyMatching': '일치하는 확장이 없습니다.',
  'explorer.extensions.emptyNone': '없음.',
  'explorer.extensions.otherOs': '다른 OS',
  'explorer.extensions.update': '업데이트',
  'explorer.extensions.setup': '설정',
  'explorer.extensions.lspMissingTitle': 'PATH에서 언어 서버 바이너리를 찾을 수 없습니다',
  'explorer.extensions.manage': '확장 관리',
  'explorer.extensions.manageNamed': '{name} 관리',
  'explorer.extensions.openDetails': '확장 세부 정보 열기',
  'explorer.extensions.updateToVersion': 'v{version}(으)로 업데이트',
  'explorer.extensions.copyId': '확장 ID 복사',
  'explorer.extensions.uninstallConfirmTitle': '"{name}" 확장을 제거하시겠습니까?',
  'explorer.extensions.uninstallConfirmDetail': '설치된 확장 파일이 디스크에서 제거됩니다.',
  'explorer.extensions.uninstalled': '"{name}" 확장을 제거했습니다.',
  'explorer.extensions.uninstallFailed': '제거 실패',
  'explorer.extensions.copiedId': '확장 ID를 복사했습니다: {id}',
  'explorer.extensions.thirdPartyLicense': '타사 라이선스',
  'explorer.extensions.licenseConfirmTitle': '{name} ({license}) 확장을 설치하시겠습니까?',
  'explorer.extensions.licenseConfirmDetail': '{name}은(는) {license} 라이선스로 배포됩니다. 로컬 데이터 디렉터리에 선택적 독립 확장으로 설치됩니다.',
  'explorer.extensions.acceptAndInstall': '동의 및 설치',
  'explorer.extensions.repaired': '"{name}" 확장을 복구했습니다.',
  'explorer.extensions.installedToast': '"{name}" 확장을 설치했습니다.',
  'explorer.extensions.operationFailed': '확장 작업 실패',
  'explorer.extensions.metaLsp': 'LSP',
  'explorer.extensions.metaRunning': '실행 중',
  'explorer.extensions.metaReady': '준비됨',
  'explorer.extensions.metaBinaryNeeded': '바이너리 필요',
  'explorer.extensions.metaInstant': '즉시 사용',
  'explorer.extensions.metaGrammars': '문법',
  'explorer.extensions.metaLangs': {
    other: '언어 {count}개'
  },
  'explorer.extensions.metaOffline': '오프라인',
  'explorer.extensions.metaCli': 'CLI',
  'explorer.extensions.metaFont': '글꼴',
  'explorer.extensions.metaFontWeights': {
    other: '글꼴 두께 {count}개'
  },
  'explorer.extensions.metaPrompt': '프롬프트',
  'explorer.extensions.metaShell': '셸',
  'explorer.extensions.metaThirdParty': '타사',

  // 통합 사이드바
  'explorer.integrations.refresh': '통합 새로 고침',
  'explorer.integrations.openSettings': '통합 설정 열기',
  'explorer.integrations.refreshed': '통합 상태를 새로 고쳤습니다.',
  'explorer.integrations.refreshFailed': '통합 상태를 새로 고칠 수 없습니다',
  'explorer.integrations.agentBridges': '에이전트 브리지',
  'explorer.integrations.clientConfigs': '클라이언트 구성',
  'explorer.integrations.systemIntegration': '시스템 통합',
  'explorer.integrations.statusOff': '꺼짐',
  'explorer.integrations.statusStarting': '시작 중',
  'explorer.integrations.claudeCodeIde': 'Claude Code IDE',
  'explorer.integrations.claudeLiveTip': '127.0.0.1:{port} ({count}개 연결됨)',
  'explorer.integrations.claudeBridgeTip': 'Claude Code IDE 브리지',
  'explorer.integrations.copyEndpoint': '엔드포인트 복사',
  'explorer.integrations.copiedClaudeEndpoint': 'Claude 브리지 엔드포인트를 복사했습니다',
  'explorer.integrations.mcpServer': 'MCP 서버',
  'explorer.integrations.mcpServerTip': '로컬 Streamable HTTP MCP 서버',
  'explorer.integrations.copyEndpointAndToken': '엔드포인트 및 토큰 복사',
  'explorer.integrations.copiedMcpEndpointAndToken': 'MCP 엔드포인트와 토큰을 복사했습니다',
  'explorer.integrations.copiedMcpEndpoint': 'MCP 엔드포인트를 복사했습니다',
  'explorer.integrations.waitingForMcp': 'MCP 엔드포인트 대기 중…',
  'explorer.integrations.enableMcpForConfigs': '구성을 복사하려면 MCP 서버를 사용하도록 설정하세요.',
  'explorer.integrations.copyConfiguration': '구성 복사',
  'explorer.integrations.copyClientConfig': '{name} 구성 복사',
  'explorer.integrations.copiedClientConfig': '{name} 구성을 복사했습니다',
  'explorer.integrations.cliOnPath': 'PATH의 CLI',
  'explorer.integrations.notFound': '찾을 수 없음',
  'explorer.integrations.checkingCli': 'CLI 상태 확인 중',
  'explorer.integrations.cliRegistered': 'byndery-cli가 PATH에 등록되어 있습니다',
  'explorer.integrations.cliNotOnPath': 'byndery-cli가 PATH에 없습니다',
  'explorer.integrations.explorerContextMenu': '탐색기 폴더 메뉴',
  'explorer.integrations.explorerContextMenuTip': '파일 탐색기에 폴더 메뉴 등록',
  'explorer.integrations.explorerFileMenu': '탐색기 파일 메뉴',
  'explorer.integrations.explorerFileMenuTip': '파일 탐색기에 파일 메뉴 등록',
  'explorer.integrations.gitBashForClaude': 'Claude용 Git Bash',
  'explorer.integrations.gitBashForClaudeTip': 'CLAUDE_CODE_GIT_BASH_PATH 내보내기',
  'explorer.integrations.binariesOnUserPath': '사용자 PATH에 바이너리 추가',
  'explorer.integrations.binariesOnUserPathTip': '확장 바이너리를 Windows 사용자 PATH에 추가',
  'explorer.integrations.binariesOnTerminalPath': '터미널 PATH에 바이너리 추가',
  'explorer.integrations.binariesOnTerminalPathTip': '확장 바이너리를 통합 터미널 PATH에 추가',
  'explorer.integrations.externalIde': '외부 IDE',
  'explorer.integrations.ideAuto': '자동',
  'explorer.integrations.ideAutoNamed': '자동 ({name})',
  'explorer.integrations.ideMissing': '{name} (찾을 수 없음)',
  'explorer.integrations.ideCustom': '사용자 지정',
  'explorer.integrations.openInExternalIde': '외부 IDE에서 활성 파일 열기',
  'explorer.integrations.languageServers': '언어 서버',
  'explorer.integrations.lspActiveCount': '활성 {count}개',
  'explorer.integrations.lspReadyCount': '준비됨 {count}개',
  'explorer.integrations.lspMissingCount': '누락됨 {count}개',
  'explorer.integrations.lspSummaryTip': '활성 {active}개, 사용 가능 {available}개',
  'explorer.integrations.lspStateActive': '활성',
  'explorer.integrations.lspStateReady': '준비됨',
  'explorer.integrations.lspStateMissing': '누락됨'
} as const

export default explorer
