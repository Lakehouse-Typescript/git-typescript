/** Every setting there is a description for, by section. */
const SETTINGS: Record<string, string> = {
  add: "ignoreErrors",
  advice: `
    addEmbeddedRepo addEmptyPathspec addIgnoredFile amWorkDir ambiguousFetchRefspec checkoutAmbiguousRemoteBranchName
    commitBeforeMerge defaultBranchName detachedHead diverging fetchRemoteHEADWarn fetchShowForcedUpdates forceDeleteBranch
    graftFileDeprecated historyUpdateRefs ignoredHook implicitIdentity mergeConflict nestedTag objectNameWarning pushAlreadyExists
    pushFetchFirst pushNeedsForce pushNonFFCurrent pushNonFFMatching pushNonFastForward pushRefNeedsUpdate pushRepoLooksLikeRef
    pushUnqualifiedRefName pushUpdateRejected rebaseTodoError refSyntax resetNoRefresh resolveConflict rmHints sequencerInUse
    setUpstreamFailure skippedCherryPicks sparseIndexExpanded statusAheadBehindWarning statusHints statusUoption
    submoduleAlternateErrorStrategyDie submoduleMergeConflict submodulesNotUpdated suggestDetachingHead updateSparsePath
    waitingForEditor worktreeAddOrphan`,
  alias: "* *.command",
  am: "keepcr messageId threeWay",
  apply: "ignoreWhitespace whitespace",
  attr: "tree",
  author: "email name",
  bitmapPseudoMerge: "<name>.decay <name>.maxMerges <name>.pattern <name>.sampleRate <name>.stableSize <name>.stableThreshold <name>.threshold",
  blame: "blankBoundary coloring date ignoreRevsFile markIgnoredLines markUnblamableLines showEmail showRoot",
  branch: `
    <name>.deleteMerged <name>.description <name>.merge <name>.mergeOptions <name>.pushRemote <name>.rebase <name>.remote
    autoSetupMerge autoSetupRebase sort`,
  browser: "<tool>.cmd <tool>.path",
  bundle: "* <id>.* <id>.uri heuristic mode version",
  checkout: "defaultRemote guess thresholdForParallelism workers",
  clean: "requireForce",
  clone: "defaultRemoteName filterSubmodules rejectShallow",
  color: `
    advice advice.hint blame.highlightRecent blame.repeatedLines branch branch.current branch.local branch.plain branch.remote
    branch.reset branch.upstream branch.worktree decorate.HEAD decorate.branch decorate.grafted decorate.remoteBranch decorate.stash
    decorate.tag diff diff.commit diff.context diff.contextBold diff.contextDimmed diff.frag diff.func diff.meta diff.new diff.newBold
    diff.newDimmed diff.newMoved diff.newMovedAlternative diff.newMovedAlternativeDimmed diff.newMovedDimmed diff.old diff.oldBold
    diff.oldDimmed diff.oldMoved diff.oldMovedAlternative diff.oldMovedAlternativeDimmed diff.oldMovedDimmed diff.plain
    diff.whitespace grep grep.column grep.context grep.filename grep.function grep.lineNumber grep.match grep.matchContext
    grep.matchSelected grep.selected grep.separator interactive interactive.error interactive.header interactive.help
    interactive.plain interactive.prompt interactive.reset pager push push.error remote remote.error remote.hint remote.success
    remote.warning showBranch status status.added status.branch status.changed status.header status.localBranch status.noBranch
    status.remoteBranch status.unmerged status.untracked status.updated transport transport.rejected ui`,
  column: "branch clean status tag ui",
  commit: "cleanup gpgSign status template verbose",
  commitGraph: "changedPaths changedPathsVersion generationVersion maxNewFilters readChangedPaths",
  committer: "email name",
  completion: "commands",
  core: `
    abbrev alternateRefsCommand alternateRefsPrefixes askPass attributesFile autocrlf bare bigFileThreshold checkRoundtripEncoding
    checkStat commentChar commentString commitGraph compression configLockTimeout createObject deltaBaseCacheLimit editor eol
    excludesFile fileMode filesRefLockTimeout fsmonitor fsmonitorHookVersion fsync fsyncMethod fsyncObjectFiles gitProxy hideDotFiles
    hooksPath ignoreCase ignoreStat lockfilePid logAllRefUpdates looseCompression maxTreeDepth multiPackIndex notesRef packedGitLimit
    packedGitWindowSize packedRefsTimeout pager precomposeUnicode preferSymlinkRefs preloadIndex protectHFS protectNTFS quotePath
    repositoryFormatVersion safecrlf sharedRepository sparseCheckout sparseCheckoutCone splitIndex sshCommand symlinks trustctime
    unsetenvvars untrackedCache useNanosec useReplaceRefs warnAmbiguousRefs whitespace worktree`,
  credential: "<url>.* helper interactive protectProtocol sanitizePrompt useHttpPath username",
  credentialCache: "ignoreSIGHUP",
  credentialStore: "lockTimeout",
  diff: `
    <driver>.binary <driver>.cachetextconv <driver>.command <driver>.textconv <driver>.trustExitCode <driver>.wordRegex
    <driver>.xfuncname algorithm autoRefreshIndex colorMoved colorMovedWS context dirstat dstPrefix external guitool ignoreSubmodules
    indentHeuristic interHunkContext mnemonicPrefix noPrefix orderFile relative renameLimit renames srcPrefix statGraphWidth
    statNameWidth submodule suppressBlankEmpty tool trustExitCode wordRegex wsErrorHighlight`,
  difftool: "<tool>.cmd <tool>.path guiDefault prompt trustExitCode",
  extensions: "*",
  fastimport: "unpackLimit",
  feature: "* experimental manyFiles",
  fetch: `
    all bundleCreationToken bundleURI followRemoteHEAD fsck.<msg-id> fsck.skipList fsckObjects negotiationAlgorithm output parallel
    prune pruneTags recurseSubmodules showForcedUpdates unpackLimit writeCommitGraph`,
  filter: "<driver>.clean <driver>.smudge",
  format: `
    attach cc commitListFormat coverFromDescription coverLetter encodeEmailHeaders filenameMaxLength forceInBodyFrom from headers
    mboxrd noprefix notes numbered outputDirectory pretty signOff signature signatureFile subjectPrefix suffix thread to useAutoBase`,
  fsck: `
    badDate badDateOverflow badEmail badFilemode badGpgsig badHeadTarget badHeaderContinuation badName badObjectSha1 badPackedRefEntry
    badPackedRefHeader badParentSha1 badRefContent badRefFiletype badRefName badRefOid badReferentName badReftableTableName badTagName
    badTimezone badTree badTreeSha1 badType duplicateEntries emptyName emptyPackedRefsFile extraHeaderEntry fullPathname
    gitattributesBlob gitattributesLarge gitattributesLineLength gitattributesMissing gitattributesSymlink gitignoreSymlink
    gitmodulesBlob gitmodulesLarge gitmodulesMissing gitmodulesName gitmodulesParse gitmodulesPath gitmodulesSymlink gitmodulesUpdate
    gitmodulesUrl hasDot hasDotdot hasDotgit largePathname mailmapSymlink missingAuthor missingCommitter missingEmail
    missingNameBeforeEmail missingObject missingSpaceBeforeDate missingSpaceBeforeEmail missingTag missingTagEntry missingTaggerEntry
    missingTree missingType missingTypeEntry multipleAuthors nulInCommit nulInHeader nullSha1 packedRefEntryNotTerminated
    packedRefUnsorted refMissingNewline skipList symlinkRef symrefTargetIsNotARef trailingRefContent treeNotSorted unknownType
    unterminatedHeader zeroPaddedDate zeroPaddedFilemode`,
  fsmonitor: "allowRemote socketDir",
  gc: `
    <pattern>.reflogExpire <pattern>.reflogExpireUnreachable aggressiveDepth aggressiveWindow auto autoDetach autoPackLimit
    bigPackThreshold cruftPacks logExpiry maxCruftSize packRefs pruneExpire recentObjectsHook reflogExpire reflogExpireUnreachable
    repackFilter repackFilterTo rerereResolved rerereUnresolved worktreePruneExpire writeCommitGraph`,
  gitcvs: "allBinary commitMsgAnnotation dbDriver dbName dbPass dbTableNamePrefix dbUser enabled logFile usecrlfattr",
  gitweb: "avatar blame category description grep highlight owner patches pickaxe remote_heads showSizes snapshot url",
  gpg: "<format>.program format minTrustLevel program ssh.allowedSignersFile ssh.defaultKeyCommand ssh.revocationFile",
  grep: "column extendedRegexp fallbackToNoIndex fullName lineNumber patternType threads",
  gui: `
    GCWarning blamehistoryctx commitMsgWidth copyBlameThreshold diffContext displayUntracked encoding fastCopyBlame
    matchTrackingBranch newBranchTemplate pruneDuringFetch spellingDictionary trustmtime`,
  guitool: `
    <name>.argPrompt <name>.cmd <name>.confirm <name>.needsFile <name>.noConsole <name>.noRescan <name>.prompt <name>.revPrompt
    <name>.revUnmerged <name>.title`,
  "hasconfig:remote": "*.url",
  help: "autoCorrect browser format htmlPath",
  hook: "<event>.enabled <event>.jobs <friendly-name>.command <friendly-name>.enabled <friendly-name>.event <friendly-name>.parallel jobs",
  http: `
    <url>.* cookieFile curloptResolve delegation emptyAuth extraHeader followRedirects keepAliveCount keepAliveIdle keepAliveInterval
    lowSpeedLimit lowSpeedTime maxRequests maxRetries maxRetryTime minSessions noEPSV pinnedPubkey postBuffer proactiveAuth proxy
    proxyAuthMethod proxySSLCAInfo proxySSLCert proxySSLCertPasswordProtected proxySSLKey retryAfter retryStatusCodes saveCookies
    schannelCheckRevoke schannelUseSSLCAInfo sslBackend sslCAInfo sslCAPath sslCert sslCertPasswordProtected sslCertType sslCipherList
    sslKey sslKeyType sslTry sslVerify sslVersion userAgent version`,
  i18n: "commitEncoding logOutputEncoding",
  imap: "authMethod folder host pass port preformattedHTML sslverify tunnel user",
  include: "path",
  includeIf: "<condition>.path",
  index: "maxPathLen recordEndOfIndexEntries recordOffsetTable skipHash sparse threads version",
  init: `
    defaultBranch defaultObjectFormat defaultObjectStorageFormat defaultRefFormat defaultRefStorageFormat defaultSubmodulePathConfig
    templateDir`,
  instaweb: "browser httpd local modulePath port",
  interactive: "diffFilter singleKey",
  log: `
    abbrevCommit date decorate diffMerges excludeDecoration follow graphColors graphIndent initialDecorationSet mailmap showRoot
    showSignature`,
  lsrefs: "unborn",
  mailinfo: "scissors",
  mailmap: "blob file",
  maintenance: `
    <task>.enabled <task>.schedule auto autoDetach commit-graph.auto geometric-repack.auto geometric-repack.splitFactor
    incremental-repack.auto loose-objects.auto loose-objects.batchSize reflog-expire.auto rerere-gc.auto strategy worktree-prune.auto`,
  man: "<tool>.cmd <tool>.path viewer",
  merge: `
    <driver>.driver <driver>.name <driver>.recursive autoStash branchdesc conflictStyle defaultToUpstream directoryRenames ff guitool
    log renameLimit renames renormalize stat suppressDest tool verbosity verifySignatures`,
  mergetool: `
    <tool>.cmd <tool>.hideResolved <tool>.path <tool>.trustExitCode <variant>.layout guiDefault hideResolved keepBackup
    keepTemporaries meld.hasOutput meld.useAutoMerge prompt writeToTemp`,
  notes: "<name>.mergeStrategy displayRef mergeStrategy rewrite.<command> rewriteMode rewriteRef",
  pack: `
    allowPackReuse compression deltaCacheLimit deltaCacheSize depth indexVersion island islandCore packSizeLimit preferBitmapTips
    readReverseIndex threads useBitmapBoundaryTraversal useBitmaps usePathWalk useSparse window windowMemory writeBitmapHashCache
    writeBitmapLookupTable writeReverseIndex`,
  pager: "<cmd>",
  pretty: "<name>",
  promisor: "acceptFromServer acceptFromServerUrl advertise checkFields quiet sendFields storeFields",
  protocol: "<name>.allow allow version",
  pull: "autoStash ff octopus rebase twohead",
  push: "autoSetupRemote default followTags gpgSign negotiate pushOption recurseSubmodules useBitmaps useForceIfIncludes",
  rebase: `
    abbreviateCommands autoSquash autoStash backend forkPoint instructionFormat maxLabelLength missingCommitsCheck rebaseMerges
    rescheduleFailedExec stat updateRefs`,
  receive: `
    advertiseAtomic advertisePushOptions autogc certNonceSeed certNonceSlop denyCurrentBranch denyDeleteCurrent denyDeletes
    denyNonFastForwards fsck.badDate fsck.badDateOverflow fsck.badEmail fsck.badFilemode fsck.badGpgsig fsck.badHeadTarget
    fsck.badHeaderContinuation fsck.badName fsck.badObjectSha1 fsck.badPackedRefEntry fsck.badPackedRefHeader fsck.badParentSha1
    fsck.badRefContent fsck.badRefFiletype fsck.badRefName fsck.badRefOid fsck.badReferentName fsck.badReftableTableName
    fsck.badTagName fsck.badTimezone fsck.badTree fsck.badTreeSha1 fsck.badType fsck.duplicateEntries fsck.emptyName
    fsck.emptyPackedRefsFile fsck.extraHeaderEntry fsck.fullPathname fsck.gitattributesBlob fsck.gitattributesLarge
    fsck.gitattributesLineLength fsck.gitattributesMissing fsck.gitattributesSymlink fsck.gitignoreSymlink fsck.gitmodulesBlob
    fsck.gitmodulesLarge fsck.gitmodulesMissing fsck.gitmodulesName fsck.gitmodulesParse fsck.gitmodulesPath fsck.gitmodulesSymlink
    fsck.gitmodulesUpdate fsck.gitmodulesUrl fsck.hasDot fsck.hasDotdot fsck.hasDotgit fsck.largePathname fsck.mailmapSymlink
    fsck.missingAuthor fsck.missingCommitter fsck.missingEmail fsck.missingNameBeforeEmail fsck.missingObject
    fsck.missingSpaceBeforeDate fsck.missingSpaceBeforeEmail fsck.missingTag fsck.missingTagEntry fsck.missingTaggerEntry
    fsck.missingTree fsck.missingType fsck.missingTypeEntry fsck.multipleAuthors fsck.nulInCommit fsck.nulInHeader fsck.nullSha1
    fsck.packedRefEntryNotTerminated fsck.packedRefUnsorted fsck.refMissingNewline fsck.skipList fsck.symlinkRef
    fsck.symrefTargetIsNotARef fsck.trailingRefContent fsck.treeNotSorted fsck.unknownType fsck.unterminatedHeader fsck.zeroPaddedDate
    fsck.zeroPaddedFilemode fsckObjects hideRefs keepAlive maxInputSize procReceiveRefs shallowUpdate unpackLimit updateServerInfo`,
  reftable: "blockSize geometricFactor indexObjects lockTimeout restartInterval",
  remote: `
    <name>.advertisedAs <name>.fetch <name>.followRemoteHEAD <name>.mirror <name>.negotiationInclude <name>.negotiationRestrict
    <name>.partialclonefilter <name>.promisor <name>.proxy <name>.proxyAuthMethod <name>.prune <name>.pruneTags <name>.push
    <name>.pushurl <name>.receivepack <name>.serverOption <name>.skipDefaultUpdate <name>.skipFetchAll <name>.tagOpt <name>.uploadpack
    <name>.url <name>.vcs pushDefault`,
  remotes: "<group>",
  repack: `
    cruftDepth cruftThreads cruftWindow cruftWindowMemory midxMustContainCruft midxNewLayerThreshold midxSplitFactor packKeptObjects
    updateServerInfo useDeltaBaseOffset useDeltaIslands writeBitmaps`,
  replay: "refAction",
  rerere: "autoUpdate enabled lockTimeout",
  revert: "reference",
  safe: "bareRepository directory",
  sendemail: `
    <identity>.<config> aliasFileType aliasesFile annotate bcc cc ccCmd chainReplyTo confirm envelopeSender forbidSendmailVariables
    from headerCmd identity imapSentFolder mailmap mailmap.blob mailmap.file multiEdit outlookidfix signedOffByCc smtpBatchSize
    smtpDomain smtpEncryption smtpPass smtpReloginDelay smtpSSLCertPath smtpSSLClientCert smtpSSLClientKey smtpServer smtpServerOption
    smtpServerPort smtpUser suppressCc suppressFrom thread to toCmd transferEncoding useImapOnly validate xmailer`,
  sequence: "editor",
  showBranch: "default",
  sideband: "<url>.* allowControlCharacters",
  sparse: "expectFilesOutsideOfPatterns",
  splitIndex: "maxPercentChange sharedIndexExpire",
  ssh: "variant",
  stash: "index showIncludeUntracked showPatch showStat",
  status: `
    aheadBehind branch compareBranches displayCommentPrefix relativePaths renameLimit renames short showStash showUntrackedFiles
    submoduleSummary`,
  submodule: `
    <name>.active <name>.branch <name>.fetchRecurseSubmodules <name>.gitdir <name>.ignore <name>.update <name>.url active
    alternateErrorStrategy alternateLocation fetchJobs propagateBranches recurse`,
  tag: "forceSignAnnotated gpgSign sort",
  tar: "umask",
  trace2: "configParams destinationDebug envVars eventBrief eventNesting eventTarget maxFiles normalBrief normalTarget perfBrief perfTarget",
  trailer: `
    <key-alias>.cmd <key-alias>.command <key-alias>.ifexists <key-alias>.ifmissing <key-alias>.key <key-alias>.where ifexists
    ifmissing separators where`,
  transfer: "advertiseObjectInfo advertiseSID bundleURI connectivityCheck credentialsInUrl fsckObjects hideRefs unpackLimit",
  uploadarchive: "allowUnreachable",
  uploadpack: `
    allowAnySHA1InWant allowFilter allowReachableSHA1InWant allowRefInWant allowTipSHA1InWant hideRefs keepAlive lazyFetchTrusted
    packObjectsHook`,
  uploadpackfilter: "<filter>.allow allow tree.maxDepth",
  url: "<base>.insteadOf <base>.pushInsteadOf",
  user: "email name signingKey useConfigOnly",
  versionsort: "suffix",
  web: "browser",
  worktree: "guessRemote useRelativePaths",
};

/** Names as they are written in the manual, with <placeholders> and stars. */
export function settingNames(): string[] {
  return Object.entries(SETTINGS).flatMap(([section, names]) => names.trim().split(/\s+/).map((n) => `${section}.${n}`));
}
