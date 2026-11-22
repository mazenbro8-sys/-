import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const ANDROID_MAIN = path.join(ROOT, 'android-captain', 'app', 'src', 'main');
const MANIFEST_PATH = path.join(ANDROID_MAIN, 'AndroidManifest.xml');
const GRADLE_PATH = path.join(ROOT, 'android-captain', 'app', 'build.gradle');
const MAIN_ACTIVITY_PATH = path.join(ANDROID_MAIN, 'java', 'sy', 'panther', 'captain', 'MainActivity.java');
const CAPTAIN_SERVICE_PATH = path.join(ANDROID_MAIN, 'java', 'sy', 'panther', 'captain', 'CaptainService.java');
const BOOT_RECEIVER_PATH = path.join(ANDROID_MAIN, 'java', 'sy', 'panther', 'captain', 'BootReceiver.java');
const NET_CFG_PATH = path.join(ANDROID_MAIN, 'res', 'xml', 'network_security_config.xml');
const BACKUP_RULES_PATH = path.join(ANDROID_MAIN, 'res', 'xml', 'backup_rules.xml');
const DATA_EXTRACT_PATH = path.join(ANDROID_MAIN, 'res', 'xml', 'data_extraction_rules.xml');
const CAPTAIN_HTML_PATH = path.join(ROOT, 'public', 'captain.html');
const PREPARED_INDEX_PATH = path.join(ANDROID_MAIN, 'assets', 'public', 'index.html');

const VIRTUAL_HOST = 'appassets.panther.sy';
const TRUSTED_SERVER_HOST = 'mashwar-app.onrender.com';
const TRUSTED_SERVER_ORIGIN = `https://${TRUSTED_SERVER_HOST}`;

/** Pure-JS mirror of MainActivity.parseStrictWebUri for boundary unit tests. */
function parseStrictWebUri(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  for (let i = 0; i < rawUrl.length; i += 1) {
    const c = rawUrl.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f || c === 0x5c) return null;
  }
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password || rawUrl.split('?')[0].split('#')[0].includes('@')) return null;
    if (!u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

/** Pure-JS mirror of MainActivity.isTrustedUrl. */
function isTrustedUrl(rawUrl) {
  const u = parseStrictWebUri(rawUrl);
  if (!u || u.protocol !== 'https:') return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  return host === VIRTUAL_HOST || host === TRUSTED_SERVER_HOST;
}

/** Pure-JS mirror of CaptainService.normalizeTrustedServerOrigin. */
function normalizeTrustedServerOrigin(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed !== rawUrl) return null;
  const u = parseStrictWebUri(trimmed);
  if (!u || u.protocol !== 'https:') return null;
  if (u.port && u.port !== '443') return null;
  if (u.hostname.toLowerCase() !== TRUSTED_SERVER_HOST) return null;
  if (u.search || u.hash) return null;
  if (u.pathname && u.pathname !== '/') return null;
  return TRUSTED_SERVER_ORIGIN;
}

/** Pure-JS mirror of MainActivity.hasDomainOrSubdomain + isNavigationUrl. */
function hasDomainOrSubdomain(host, domain) {
  if (!host || !domain) return false;
  const h = host.toLowerCase();
  const d = domain.toLowerCase();
  return h === d || h.endsWith('.' + d);
}

function isNavigationUrl(rawUrl) {
  const u = parseStrictWebUri(rawUrl);
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) return false;
  const host = u.hostname.toLowerCase();
  const p = u.pathname || '';
  if (host === 'maps.google.com' || host === 'maps.app.goo.gl') return true;
  if (hasDomainOrSubdomain(host, 'waze.com')) return true;
  if (host === 'www.google.com' || host === 'google.com') {
    return p === '/maps' || p.startsWith('/maps/');
  }
  return false;
}

/** Pure-JS mirror of MainActivity.sanitizeVirtualAssetPath. */
function sanitizeVirtualAssetPath(rawEncodedPath, decodedPath) {
  if (!rawEncodedPath || !decodedPath) return null;
  const rawLower = rawEncodedPath.toLowerCase();
  if (
    rawLower.includes('..') ||
    rawLower.includes('%2e') ||
    rawLower.includes('\\') ||
    rawLower.includes('%5c') ||
    rawLower.includes('%2f') ||
    rawLower.includes('%00')
  ) {
    return null;
  }
  if (
    decodedPath.includes('..') ||
    decodedPath.includes('\\') ||
    decodedPath.includes('\0') ||
    decodedPath.startsWith('//')
  ) {
    return null;
  }
  if (rawEncodedPath === '/' && decodedPath === '/') {
    return 'public/index.html';
  }
  if (!decodedPath.startsWith('/')) return null;
  const rel = decodedPath.slice(1);
  if (!rel || rel.startsWith('/')) return null;
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.' || seg === '..' || seg.includes(':')) return null;
  }
  return 'public/' + rel;
}

/** Extract a complete Java method (signature + balanced body) starting from its signature marker. */
function extractJavaMethod(source, signaturePattern) {
  const match = signaturePattern.exec(source);
  assert.ok(match, `Missing method matching ${signaturePattern}`);
  const start = match.index;
  const braceOpen = source.indexOf('{', start);
  assert.ok(braceOpen > start, `Missing opening brace for ${signaturePattern}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = braceOpen; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for ${signaturePattern}`);
}

test('F-06 / F-13: AndroidManifest, gradle version 10/1.4.4, and XML security/backup rules are hardened', () => {
  const manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const gradle = fs.readFileSync(GRADLE_PATH, 'utf8');
  const netCfg = fs.readFileSync(NET_CFG_PATH, 'utf8');
  const backupRules = fs.readFileSync(BACKUP_RULES_PATH, 'utf8');
  const dataExtract = fs.readFileSync(DATA_EXTRACT_PATH, 'utf8');

  assert.doesNotMatch(manifest, /android:usesCleartextTraffic="true"/);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.match(manifest, /android:fullBackupContent="@xml\/backup_rules"/);
  assert.match(manifest, /android:dataExtractionRules="@xml\/data_extraction_rules"/);
  assert.match(manifest, /android:versionCode="10"/);
  assert.match(manifest, /android:versionName="1\.4\.4"/);
  assert.match(gradle, /versionCode\s+10\b/);
  assert.match(gradle, /versionName\s+"1\.4\.4"/);

  assert.match(netCfg, /<base-config\s+cleartextTrafficPermitted="false"/);
  assert.doesNotMatch(netCfg, /cleartextTrafficPermitted="true"/);

  assert.match(backupRules, /<exclude\s+domain="sharedpref"\s+path="panther_prefs\.xml"\s*\/>/);
  assert.match(backupRules, /<exclude\s+domain="sharedpref"\s+path="\."\s*\/>/);
  assert.match(dataExtract, /<cloud-backup>[\s\S]*<exclude\s+domain="sharedpref"\s+path="panther_prefs\.xml"/);
  assert.match(dataExtract, /<device-transfer>[\s\S]*<exclude\s+domain="sharedpref"\s+path="panther_prefs\.xml"/);
});

test('F-06 / F-16: MainActivity enforces WebView origin allowlist, JsBridge guards, CSP headers, traversal rejection, and lifecycle', () => {
  const javaMain = fs.readFileSync(MAIN_ACTIVITY_PATH, 'utf8');
  const captainHtml = fs.readFileSync(CAPTAIN_HTML_PATH, 'utf8');
  const metaMatch = captainHtml.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(metaMatch, 'captain.html must contain Content-Security-Policy meta tag');
  const expectedCsp = metaMatch[1];

  // WebSettings hardening
  assert.match(javaMain, /MIXED_CONTENT_NEVER_ALLOW/);
  assert.doesNotMatch(javaMain, /MIXED_CONTENT_ALWAYS_ALLOW/);
  assert.match(javaMain, /setAllowFileAccess\(false\)/);
  assert.match(javaMain, /setAllowContentAccess\(false\)/);
  assert.match(javaMain, /setAllowFileAccessFromFileURLs\(false\)/);
  assert.match(javaMain, /setAllowUniversalAccessFromFileURLs\(false\)/);
  assert.match(javaMain, /setSupportMultipleWindows\(false\)/);

  // Origin allowlist & navigation rules
  assert.match(javaMain, /VIRTUAL_HOST\s*=\s*"appassets\.panther\.sy"/);
  assert.match(javaMain, /CaptainService\.TRUSTED_SERVER_HOST/);
  assert.match(javaMain, /static boolean isTrustedUrl\(String rawUrl\)/);
  assert.match(javaMain, /VIRTUAL_HOST\.equalsIgnoreCase\(host\)\s*\|\|\s*TRUSTED_SERVER_HOST\.equalsIgnoreCase\(host\)/);
  assert.doesNotMatch(javaMain, /contains\("google\.com"\)/);
  assert.match(javaMain, /hasDomainOrSubdomain\(host,\s*"waze\.com"\)/);
  assert.match(javaMain, /"maps\.google\.com"\.equals\(host\)/);
  assert.match(javaMain, /"maps\.app\.goo\.gl"\.equals\(host\)/);
  assert.match(javaMain, /ActivityNotFoundException/);
  assert.match(javaMain, /if \(isTrustedUrl\(rawUrl\)\)\s*\{\s*return false;\s*\}/);

  // External intent missing-handler Arabic Toast feedback
  const extBody = extractJavaMethod(javaMain, /private void openExternalIntent\(/);
  assert.match(extBody, /catch\s*\(ActivityNotFoundException\b[\s\S]*Toast\.makeText\([\s\S]*"لا يوجد تطبيق لفتح هذا الرابط"/);

  // Every @JavascriptInterface method checks isCallerPageTrusted(), isCallerPageTrusted waits 1500ms, and syncState clear-logout bypasses timeout safely
  const jsIfaces = [...javaMain.matchAll(/@JavascriptInterface\s+public\s+\S+\s+(\w+)\s*\(/g)];
  assert.equal(jsIfaces.length, 5, 'MainActivity JsBridge must expose exact 5 bridged methods');
  for (const m of jsIfaces) {
    const body = extractJavaMethod(javaMain, new RegExp(`public\\s+\\S+\\s+${m[1]}\\s*\\(`));
    assert.match(body, /isCallerPageTrusted\(\)/, `${m[1]} must call isCallerPageTrusted()`);
  }
  const trustBody = extractJavaMethod(javaMain, /private boolean isCallerPageTrusted\(/);
  assert.match(trustBody, /latch\.await\(1500,\s*TimeUnit\.MILLISECONDS\)/);
  assert.doesNotMatch(trustBody, /latch\.await\(500,\s*TimeUnit\.MILLISECONDS\)/);
  assert.match(javaMain, /webView\.getUrl\(\)|wv\.getUrl\(\)/);
  const syncBody = extractJavaMethod(javaMain, /public void syncState\(/);
  assert.match(syncBody, /boolean isClearLogout = cleanUrl\.isEmpty\(\) && !online && cleanToken\.isEmpty\(\);/);
  assert.match(syncBody, /if \(!callerTrusted && !isClearLogout\)[\s\S]*return;/);
  assert.match(syncBody, /CaptainService\.normalizeTrustedServerOrigin\(cleanUrl\)/);

  // Geolocation gated to trusted origins
  const geoBody = extractJavaMethod(javaMain, /public void onGeolocationPermissionsShowPrompt\(/);
  assert.match(geoBody, /boolean allowed = isTrustedUrl\(origin\);\s*callback\.invoke\(origin,\s*allowed,\s*false\);/);

  // shouldInterceptRequest headers, no ACAO *, traversal rejection, externalized apk-env.js for script-src 'self'
  assert.doesNotMatch(javaMain, /Access-Control-Allow-Origin/);
  assert.match(javaMain, /X-Content-Type-Options",\s*"nosniff"/);
  assert.ok(javaMain.includes(`CAPTAIN_CSP = "${expectedCsp}"`), 'CAPTAIN_CSP must match captain.html CSP meta tag');
  assert.match(javaMain, /rawLower\.contains\("\.\."\)/);
  assert.match(javaMain, /rawLower\.contains\("%2e"\)/);
  assert.match(javaMain, /"public\/apk-env\.js"\.equals\(assetPath\)/);
  assert.match(javaMain, /<script src=\\"apk-env\.js\\"><\/script>/);

  // Verify prepared assets index.html bootstrap matches MainActivity replacement pattern so no inline script runs under CSP
  if (fs.existsSync(PREPARED_INDEX_PATH)) {
    const preparedHtml = fs.readFileSync(PREPARED_INDEX_PATH, 'utf8');
    const inlineMatch = preparedHtml.match(/<script>window\.PANTHER_APK=true;window\.PANTHER_DEFAULT_SERVER=[^<]*;<\/script>/);
    assert.ok(inlineMatch, 'Prepared APK index.html should match MainActivity APK_INLINE_ENV_PATTERN');
    const servedHtml = preparedHtml.replace(inlineMatch[0], '<script src="apk-env.js"></script>');
    assert.doesNotMatch(servedHtml, /<script>[\s\S]*?<\/script>/i, 'Served index.html must contain zero inline scripts under script-src self');
  }

  // F-16 lifecycle: sequential permissions -> battery exemption, safe onDestroy, no deprecated onBackPressed override
  const onCreateBody = extractJavaMethod(javaMain, /protected void onCreate\(Bundle savedInstanceState\)/);
  assert.match(onCreateBody, /requestAppPermissions\(\)/);
  assert.doesNotMatch(onCreateBody, /requestBatteryExemption\(\)/, 'onCreate must not fire battery exemption concurrently with permissions');
  const permBody = extractJavaMethod(javaMain, /private void requestAppPermissions\(\)/);
  assert.match(permBody, /if \(!perms\.isEmpty\(\)\)[\s\S]*requestPermissions[\s\S]*return;\s*\}/);
  assert.match(permBody, /requestBatteryExemption\(\)/);
  const permResBody = extractJavaMethod(javaMain, /public void onRequestPermissionsResult\(/);
  assert.match(permResBody, /requestBatteryExemption\(\)/);

  const onDestroyBody = extractJavaMethod(javaMain, /protected void onDestroy\(\)/);
  assert.match(onDestroyBody, /wv\.stopLoading\(\)/);
  assert.match(onDestroyBody, /wv\.removeJavascriptInterface\("PantherNative"\)/);
  assert.match(onDestroyBody, /wv\.destroy\(\)/);

  assert.doesNotMatch(javaMain, /onBackPressed\s*\(/);
  assert.match(javaMain, /getOnBackInvokedDispatcher\(\)\.registerOnBackInvokedCallback/);
  assert.match(javaMain, /KeyEvent\.KEYCODE_BACK/);
  assert.match(javaMain, /webView\.canGoBack\(\)/);
  assert.match(javaMain, /moveTaskToBack\(true\)/);
});

test('F-13 / F-06 / F-16: CaptainService & BootReceiver validate server_url, guard RejectedExecution, bound wakeLock, privatize lockscreen, and reuse chime executor', () => {
  const javaSvc = fs.readFileSync(CAPTAIN_SERVICE_PATH, 'utf8');
  const bootJava = fs.readFileSync(BOOT_RECEIVER_PATH, 'utf8');

  // Defense-in-depth server_url validation
  assert.match(javaSvc, /public static String normalizeTrustedServerOrigin\(String rawUrl\)/);
  for (const methodSig of [
    /private boolean hasValidOnlinePrefs\(/,
    /private void checkCaptainState\(/,
    /private void checkUnreadMessages\(/,
    /public void onTaskRemoved\(/,
    /private void postLocationAttempt\(/,
  ]) {
    const body = extractJavaMethod(javaSvc, methodSig);
    assert.match(body, /normalizeTrustedServerOrigin\(/, `${methodSig} must validate server_url`);
  }
  assert.match(bootJava, /CaptainService\.normalizeTrustedServerOrigin\(/);

  // RejectedExecutionException handling + shutdown lock safety + cold-start regression guard:
  // onStartCommand calls startLocationTracking() before startPolling() sets serviceRunning = true,
  // so location startup and fix pipeline must gate on `!stopping` rather than `serviceRunning`.
  assert.match(javaSvc, /catch\s*\(RejectedExecutionException\b/);
  for (const locMethod of [
    /private void ensureLocationWorkersLocked\(/,
    /private void startLocationTracking\(/,
    /private void onNativeLocationFix\(/,
    /private void postLocationAttempt\(/,
    /private void scheduleSingleRetry\(/,
  ]) {
    const body = extractJavaMethod(javaSvc, locMethod);
    const bodyNoComments = body.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(bodyNoComments, /\bserviceRunning\b/, `${locMethod} must not depend on serviceRunning (cold-start regression guard)`);
    assert.match(bodyNoComments, /\bstopping\b/, `${locMethod} must guard lifecycle using stopping`);
  }
  const onStartCmdBody = extractJavaMethod(javaSvc, /public int onStartCommand\(/);
  assert.match(onStartCmdBody, /stopping = false;[\s\S]*startLocationTracking\(\);[\s\S]*startPolling\(\);/);
  const fixBody = extractJavaMethod(javaSvc, /private void onNativeLocationFix\(/);
  assert.match(fixBody, /catch\s*\(RejectedExecutionException\s+ignored\)/);
  const onDestroyBody = extractJavaMethod(javaSvc, /public void onDestroy\(\)/);
  assert.match(onDestroyBody, /stopping = true;\s*serviceRunning = false;\s*synchronized \(locLock\)/);

  // Bounded wakeLock.acquire(WAKELOCK_TIMEOUT_MS), no untimed wakeLock.acquire()
  assert.doesNotMatch(javaSvc, /wakeLock\.acquire\(\s*\)/);
  assert.match(javaSvc, /wakeLock\.setReferenceCounted\(false\)/);
  assert.match(javaSvc, /wakeLock\.acquire\(WAKELOCK_TIMEOUT_MS\)/);
  const checkStateBody = extractJavaMethod(javaSvc, /private void checkCaptainState\(/);
  assert.match(checkStateBody, /acquireOrRenewWakeLock\(\)/);
  assert.match(checkStateBody, /releaseWakeLock\(\)/);
  assert.match(onDestroyBody, /releaseWakeLock\(\)/);

  // Notification lockscreen visibility: VISIBILITY_PUBLIC removed, VISIBILITY_PRIVATE + setPublicVersion present
  assert.doesNotMatch(javaSvc, /VISIBILITY_PUBLIC/);
  assert.match(javaSvc, /VISIBILITY_PRIVATE/);
  const offerNotifBody = extractJavaMethod(javaSvc, /private void showOrderAlertNotification\(/);
  assert.match(offerNotifBody, /setVisibility\(Notification\.VISIBILITY_PRIVATE\)/);
  assert.match(offerNotifBody, /setPublicVersion\(/);
  assert.match(offerNotifBody, /"طلب جديد"/);
  assert.match(offerNotifBody, /setFullScreenIntent\(pi,\s*true\)/);

  const adminBuilderBody = extractJavaMethod(javaSvc, /private Notification\.Builder createAdminMessageBuilder\(/);
  assert.match(adminBuilderBody, /setVisibility\(Notification\.VISIBILITY_PRIVATE\)/);
  assert.match(adminBuilderBody, /setPublicVersion\(/);
  assert.match(adminBuilderBody, /"رسالة جديدة من الإدارة"/);

  // F-16 chime runs on single reusable ExecutorService and shuts down in onDestroy
  const chimeBody = extractJavaMethod(javaSvc, /private void playMessageChime\(/);
  assert.match(chimeBody, /chimeExecutor/);
  assert.match(chimeBody, /Executors\.newSingleThreadExecutor/);
  assert.doesNotMatch(chimeBody, /new Thread\([\s\S]*\.start\(\)/);
  assert.match(onDestroyBody, /chimeExecutor\.shutdownNow\(\)/);
});

test('Regression: CaptainService offer alarm, siren, and tone methods are byte-identical to HEAD', () => {
  const headSvc = execFileSync(
    'git',
    ['show', 'HEAD:android-captain/app/src/main/java/sy/panther/captain/CaptainService.java'],
    { cwd: ROOT, encoding: 'utf8' }
  ).replace(/\r\n/g, '\n');
  const curSvc = fs.readFileSync(CAPTAIN_SERVICE_PATH, 'utf8').replace(/\r\n/g, '\n');

  const preservedPatterns = [
    /public synchronized void startSiren\(/,
    /private void playShortBeep\(/,
    /private static String normalizeCaptainTone\(/,
    /private short\[\] buildCaptainPcm\(/,
    /private void addTonePulse\(/,
    /public static void stopSiren\(/,
    /private void vibrateBrief\(/,
  ];
  for (const pat of preservedPatterns) {
    assert.equal(
      extractJavaMethod(curSvc, pat),
      extractJavaMethod(headSvc, pat),
      `Method ${pat} must remain byte-identical to HEAD`
    );
  }
});

test('URL allowlist, server-origin normalization, navigation host matching, and path traversal sanitizer behave strictly', () => {
  // Trusted WebView origins
  assert.equal(isTrustedUrl('https://appassets.panther.sy/index.html'), true);
  assert.equal(isTrustedUrl('https://appassets.panther.sy'), true);
  assert.equal(isTrustedUrl('https://mashwar-app.onrender.com/captain'), true);
  assert.equal(isTrustedUrl('https://mashwar-app.onrender.com'), true);

  assert.equal(isTrustedUrl('http://appassets.panther.sy/index.html'), false);
  assert.equal(isTrustedUrl('http://mashwar-app.onrender.com'), false);
  assert.equal(isTrustedUrl('https://mashwar-app.onrender.com.evil.com'), false);
  assert.equal(isTrustedUrl('https://evilmashwar-app.onrender.com'), false);
  assert.equal(isTrustedUrl('https://appassets.panther.sy:8443/index.html'), false);
  assert.equal(isTrustedUrl('https://evil.com@mashwar-app.onrender.com/captain'), false);
  assert.equal(isTrustedUrl('javascript:alert(1)'), false);
  assert.equal(isTrustedUrl('file:///etc/passwd'), false);
  assert.equal(isTrustedUrl('https://mashwar-app.onrender.com\\@evil.com'), false);

  // Captain server_url strict origin validation
  assert.equal(normalizeTrustedServerOrigin('https://mashwar-app.onrender.com'), 'https://mashwar-app.onrender.com');
  assert.equal(normalizeTrustedServerOrigin('https://mashwar-app.onrender.com/'), 'https://mashwar-app.onrender.com');
  assert.equal(normalizeTrustedServerOrigin('https://mashwar-app.onrender.com/evil'), null);
  assert.equal(normalizeTrustedServerOrigin('https://mashwar-app.onrender.com?x=1'), null);
  assert.equal(normalizeTrustedServerOrigin('http://mashwar-app.onrender.com'), null);
  assert.equal(normalizeTrustedServerOrigin('https://sub.mashwar-app.onrender.com'), null);
  assert.equal(normalizeTrustedServerOrigin('https://user@mashwar-app.onrender.com'), null);
  assert.equal(normalizeTrustedServerOrigin(''), null);

  // Navigation host allowlist (dot-boundary suffix check, no substring bugs)
  assert.equal(isNavigationUrl('https://maps.google.com/?q=33.5,36.3'), true);
  assert.equal(isNavigationUrl('https://www.google.com/maps/dir/?api=1&destination=33.5,36.3'), true);
  assert.equal(isNavigationUrl('https://maps.app.goo.gl/abc123'), true);
  assert.equal(isNavigationUrl('https://waze.com/ul?ll=33.5,36.3&navigate=yes'), true);
  assert.equal(isNavigationUrl('https://ul.waze.com/ul?ll=33.5,36.3'), true);

  assert.equal(isNavigationUrl('https://evilgoogle.com/maps'), false);
  assert.equal(isNavigationUrl('https://google.com.evil.com/maps'), false);
  assert.equal(isNavigationUrl('https://www.google.com/search?q=1'), false);
  assert.equal(isNavigationUrl('https://evilwaze.com/ul'), false);
  assert.equal(isNavigationUrl('https://waze.com.attacker.tld/ul'), false);

  // Virtual host asset path sanitizer
  assert.equal(sanitizeVirtualAssetPath('/index.html', '/index.html'), 'public/index.html');
  assert.equal(sanitizeVirtualAssetPath('/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.js'), 'public/vendor/leaflet/leaflet.js');
  assert.equal(sanitizeVirtualAssetPath('/', '/'), 'public/index.html');

  assert.equal(sanitizeVirtualAssetPath('', ''), null);
  assert.equal(sanitizeVirtualAssetPath(null, '/index.html'), null);
  assert.equal(sanitizeVirtualAssetPath('//etc/passwd', '//etc/passwd'), null);
  assert.equal(sanitizeVirtualAssetPath('/../secret.txt', '/../secret.txt'), null);
  assert.equal(sanitizeVirtualAssetPath('/a/../../b', '/b'), null);
  assert.equal(sanitizeVirtualAssetPath('/%2e%2e/secret', '/../secret'), null);
  assert.equal(sanitizeVirtualAssetPath('/%2E%2e/secret', '/../secret'), null);
  assert.equal(sanitizeVirtualAssetPath('/foo\\bar', '/foo\\bar'), null);
  assert.equal(sanitizeVirtualAssetPath('/%5c../x', '/\\../x'), null);
  assert.equal(sanitizeVirtualAssetPath('/%2fetc/passwd', '//etc/passwd'), null);
  assert.equal(sanitizeVirtualAssetPath('/%00', '/\0'), null);
  assert.equal(sanitizeVirtualAssetPath('/a/./b', '/a/./b'), null);
  assert.equal(sanitizeVirtualAssetPath('/dir/', '/dir/'), null);
});
