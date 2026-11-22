package sy.panther.captain;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;
import android.view.KeyEvent;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

public class MainActivity extends Activity {
    private static final String TAG = "PantherMainActivity";
    private static final String VIRTUAL_HOST = "appassets.panther.sy";
    private static final String VIRTUAL_ORIGIN = "https://" + VIRTUAL_HOST;
    // Production server origin matches DEFAULT_APK_SERVER in public/shared.js and scripts/prepare-apk.js
    private static final String TRUSTED_SERVER_HOST = CaptainService.TRUSTED_SERVER_HOST;
    private static final String TRUSTED_SERVER_ORIGIN = CaptainService.TRUSTED_SERVER_ORIGIN;
    // Mirrors public/captain.html CSP meta policy
    private static final String CAPTAIN_CSP = "default-src 'self' https://appassets.panther.sy; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https://appassets.panther.sy https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://*.basemaps.cartocdn.com https://*.google.com https://*.googleapis.com https://*.gstatic.com; connect-src 'self' https://appassets.panther.sy http: https: ws: wss: https://router.project-osrm.org https://nominatim.openstreetmap.org; object-src 'none'; base-uri 'self';";
    private static final Pattern APK_INLINE_ENV_PATTERN = Pattern.compile("<script>window\\.PANTHER_APK=true;window\\.PANTHER_DEFAULT_SERVER=[^<]*;</script>");

    private WebView webView;
    private volatile boolean activityVisible = false;
    private volatile boolean activityDestroyed = false;
    private volatile String lastKnownWebViewUrl = null;
    private boolean batteryExemptionPrompted = false;
    private Object backCallback = null;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private static final class Api33BackHelper {
        static Object register(Activity activity, Runnable onBack) {
            android.window.OnBackInvokedCallback cb = onBack::run;
            activity.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                cb
            );
            return cb;
        }

        static void unregister(Activity activity, Object cb) {
            if (cb instanceof android.window.OnBackInvokedCallback) {
                activity.getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(
                    (android.window.OnBackInvokedCallback) cb
                );
            }
        }
    }

    static URI parseStrictWebUri(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty()) return null;
        for (int i = 0; i < rawUrl.length(); i++) {
            char c = rawUrl.charAt(i);
            if (c <= 0x20 || c == 0x7f || c == '\\') return null;
        }
        try {
            URI uri = URI.create(rawUrl);
            String scheme = uri.getScheme();
            if (scheme == null) return null;
            String auth = uri.getRawAuthority();
            if (uri.getRawUserInfo() != null || auth == null || auth.contains("@")) return null;
            String host = uri.getHost();
            if (host == null || host.isEmpty()) return null;
            return uri;
        } catch (Exception e) {
            return null;
        }
    }

    static boolean isTrustedUrl(String rawUrl) {
        URI uri = parseStrictWebUri(rawUrl);
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme())) return false;
        int port = uri.getPort();
        if (port != -1 && port != 443) return false;
        String host = uri.getHost();
        return VIRTUAL_HOST.equalsIgnoreCase(host) || TRUSTED_SERVER_HOST.equalsIgnoreCase(host);
    }

    static boolean hasDomainOrSubdomain(String host, String domain) {
        if (host == null || domain == null || host.isEmpty() || domain.isEmpty()) return false;
        String h = host.toLowerCase(Locale.ROOT);
        String d = domain.toLowerCase(Locale.ROOT);
        return h.equals(d) || h.endsWith("." + d);
    }

    static boolean isNavigationUrl(String rawUrl) {
        URI uri = parseStrictWebUri(rawUrl);
        if (uri == null) return false;
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        if (!"https".equals(scheme) && !"http".equals(scheme)) return false;
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        String path = uri.getPath() != null ? uri.getPath() : "";
        if ("maps.google.com".equals(host) || "maps.app.goo.gl".equals(host)) {
            return true;
        }
        if (hasDomainOrSubdomain(host, "waze.com")) {
            return true;
        }
        if ("www.google.com".equals(host) || "google.com".equals(host)) {
            return "/maps".equals(path) || path.startsWith("/maps/");
        }
        return false;
    }

    static String sanitizeVirtualAssetPath(String rawEncodedPath, String decodedPath) {
        if (rawEncodedPath == null || rawEncodedPath.isEmpty() || decodedPath == null || decodedPath.isEmpty()) {
            return null;
        }
        String rawLower = rawEncodedPath.toLowerCase(Locale.ROOT);
        if (rawLower.contains("..")
                || rawLower.contains("%2e")
                || rawLower.contains("\\")
                || rawLower.contains("%5c")
                || rawLower.contains("%2f")
                || rawLower.contains("%00")) {
            return null;
        }
        if (decodedPath.contains("..")
                || decodedPath.contains("\\")
                || decodedPath.contains("\0")
                || decodedPath.startsWith("//")) {
            return null;
        }
        if ("/".equals(rawEncodedPath) && "/".equals(decodedPath)) {
            return "public/index.html";
        }
        if (!decodedPath.startsWith("/")) {
            return null;
        }
        String rel = decodedPath.substring(1);
        if (rel.isEmpty() || rel.startsWith("/")) {
            return null;
        }
        String[] segments = rel.split("/", -1);
        for (String seg : segments) {
            if (seg.isEmpty() || ".".equals(seg) || "..".equals(seg) || seg.contains(":")) {
                return null;
            }
        }
        return "public/" + rel;
    }

    private boolean isCallerPageTrusted() {
        if (activityDestroyed) return false;
        final WebView wv = webView;
        if (wv == null) return false;
        if (!isTrustedUrl(lastKnownWebViewUrl)) return false;
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return isTrustedUrl(wv.getUrl());
        }
        final String[] liveUrlHolder = new String[1];
        final CountDownLatch latch = new CountDownLatch(1);
        mainHandler.post(() -> {
            try {
                if (!activityDestroyed && webView != null) {
                    liveUrlHolder[0] = webView.getUrl();
                }
            } finally {
                latch.countDown();
            }
        });
        try {
            if (!latch.await(1500, TimeUnit.MILLISECONDS)) {
                return false;
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
        return isTrustedUrl(liveUrlHolder[0]);
    }

    public class JsBridge {
        @JavascriptInterface
        public void syncState(String serverUrl, String token, boolean online) {
            String cleanUrl = serverUrl != null ? serverUrl.trim() : "";
            String cleanToken = token != null ? token : "";
            boolean isClearLogout = cleanUrl.isEmpty() && !online && cleanToken.isEmpty();
            boolean callerTrusted = isCallerPageTrusted();

            if (!callerTrusted && !isClearLogout) {
                Log.w(TAG, "Rejected syncState from untrusted caller page");
                return;
            }

            SharedPreferences prefs = getSharedPreferences("panther_prefs", MODE_PRIVATE);

            if (isClearLogout) {
                if (!callerTrusted) {
                    Log.w(TAG, "Proceeding with syncState clear-state despite unverified caller");
                }
                prefs.edit()
                    .putString("server_url", "")
                    .putString("token", "")
                    .putBoolean("online", false)
                    .apply();
                CaptainService.stopSiren();
                Intent svc = new Intent(MainActivity.this, CaptainService.class);
                svc.setAction("STOP_SERVICE");
                try {
                    startService(svc);
                } catch (Exception ignored) {}
                return;
            }

            String trustedServer = CaptainService.normalizeTrustedServerOrigin(cleanUrl);
            if (trustedServer == null) {
                Log.w(TAG, "Rejected syncState with untrusted serverUrl");
                return;
            }

            prefs.edit()
                .putString("server_url", trustedServer)
                .putString("token", cleanToken)
                .putBoolean("online", online)
                .apply();

            Intent svc = new Intent(MainActivity.this, CaptainService.class);
            if (online && !cleanToken.isEmpty()) {
                if (activityVisible && hasFineLocation()) {
                    svc.setAction(CaptainService.ACTION_START_FOREGROUND_LOCATION);
                } else {
                    svc.setAction(CaptainService.ACTION_START_DATASYNC);
                }
                startServiceCompat(svc);
            } else {
                CaptainService.stopSiren();
                svc.setAction("STOP_SERVICE");
                try {
                    startService(svc);
                } catch (Exception ignored) {}
            }
        }

        @JavascriptInterface
        public boolean isNativeTrackingActive() {
            if (!isCallerPageTrusted()) return false;
            return CaptainService.isNativeTrackingActive();
        }

        @JavascriptInterface
        public void stopSiren() {
            if (!isCallerPageTrusted()) return;
            CaptainService.stopSiren();
        }

        @JavascriptInterface
        public void setTone(String tone) {
            if (!isCallerPageTrusted()) return;
            // No-op: captain alarm uses the single fixed melody ("نغمة الطلب الجديد").
        }

        @JavascriptInterface
        public void setVibrate(boolean enabled) {
            if (!isCallerPageTrusted()) return;
            SharedPreferences prefs = getSharedPreferences("panther_prefs", MODE_PRIVATE);
            prefs.edit().putBoolean("vibrate", enabled).apply();
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        activityDestroyed = false;
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        getWindow().addFlags(
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON |
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED |
            WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
        );
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            getWindow().setStatusBarColor(Color.parseColor("#18181b"));
            getWindow().setNavigationBarColor(Color.parseColor("#18181b"));
        }

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#09090b"));
        setContentView(webView);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setGeolocationEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportMultipleWindows(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }

        webView.addJavascriptInterface(new JsBridge(), "PantherNative");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                boolean allowed = isTrustedUrl(origin);
                callback.invoke(origin, allowed, false);
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                lastKnownWebViewUrl = url;
                super.onPageStarted(view, url, favicon);
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                lastKnownWebViewUrl = url;
                super.doUpdateVisitedHistory(view, url, isReload);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                lastKnownWebViewUrl = url;
                super.onPageFinished(view, url);
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request != null ? request.getUrl() : null;
                if (uri != null && isVirtualAssetRequest(uri)) {
                    String assetPath = sanitizeVirtualAssetPath(uri.getEncodedPath(), uri.getPath());
                    if (assetPath == null) {
                        return buildNotFoundResponse();
                    }
                    if ("public/apk-env.js".equals(assetPath)) {
                        String envJs = "window.PANTHER_APK=true;window.PANTHER_DEFAULT_SERVER=\""
                            + TRUSTED_SERVER_ORIGIN + "\";\n";
                        return new WebResourceResponse(
                            "application/javascript",
                            "UTF-8",
                            200,
                            "OK",
                            buildAssetHeaders("no-cache"),
                            new ByteArrayInputStream(envJs.getBytes(StandardCharsets.UTF_8))
                        );
                    }
                    try (InputStream is = getAssets().open(assetPath)) {
                        byte[] bytes = readAllBytes(is);
                        if ("public/index.html".equals(assetPath)) {
                            String html = new String(bytes, StandardCharsets.UTF_8);
                            html = APK_INLINE_ENV_PATTERN.matcher(html).replaceFirst("<script src=\"apk-env.js\"></script>");
                            bytes = html.getBytes(StandardCharsets.UTF_8);
                        }
                        String mime = guessMime(assetPath);
                        String encoding = (mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") || mime.contains("xml")) ? "UTF-8" : null;
                        return new WebResourceResponse(mime, encoding, 200, "OK", buildAssetHeaders("no-cache"), new ByteArrayInputStream(bytes));
                    } catch (Exception e) {
                        return buildNotFoundResponse();
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request != null ? request.getUrl() : null;
                if (uri == null) return true;
                String rawUrl = uri.toString();
                String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.ROOT) : "";

                if ("tel".equals(scheme) || "geo".equals(scheme) || "mailto".equals(scheme) || "whatsapp".equals(scheme)) {
                    openExternalIntent(uri);
                    return true;
                }

                if ("https".equals(scheme) || "http".equals(scheme)) {
                    if (isTrustedUrl(rawUrl)) {
                        return false;
                    }
                    if (isNavigationUrl(rawUrl)) {
                        openExternalIntent(uri);
                        return true;
                    }
                    openExternalIntent(uri);
                    return true;
                }

                return true;
            }
        });

        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = Api33BackHelper.register(this, this::handleBackNavigation);
        }

        try (InputStream testAsset = getAssets().open("public/index.html")) {
            String startUrl = VIRTUAL_ORIGIN + "/index.html";
            lastKnownWebViewUrl = startUrl;
            webView.loadUrl(startUrl);
        } catch (Exception e) {
            SharedPreferences prefs = getSharedPreferences("panther_prefs", MODE_PRIVATE);
            String fallbackSrv = CaptainService.normalizeTrustedServerOrigin(prefs.getString("server_url", ""));
            if (fallbackSrv == null) {
                fallbackSrv = TRUSTED_SERVER_ORIGIN;
            }
            String fallbackUrl = fallbackSrv + "/captain";
            lastKnownWebViewUrl = fallbackUrl;
            webView.loadUrl(fallbackUrl);
        }

        requestAppPermissions();
    }

    private static boolean isVirtualAssetRequest(Uri uri) {
        if (uri == null) return false;
        if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
        if (uri.getUserInfo() != null) return false;
        int port = uri.getPort();
        if (port != -1 && port != 443) return false;
        return VIRTUAL_HOST.equalsIgnoreCase(uri.getHost());
    }

    private static Map<String, String> buildAssetHeaders(String cacheControl) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", cacheControl);
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Content-Security-Policy", CAPTAIN_CSP);
        return headers;
    }

    private static WebResourceResponse buildNotFoundResponse() {
        byte[] errBytes = "Not found".getBytes(StandardCharsets.UTF_8);
        return new WebResourceResponse(
            "text/plain",
            "UTF-8",
            404,
            "Not Found",
            buildAssetHeaders("no-store"),
            new ByteArrayInputStream(errBytes)
        );
    }

    private static byte[] readAllBytes(InputStream is) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = is.read(buf)) != -1) {
            bos.write(buf, 0, n);
        }
        return bos.toByteArray();
    }

    private void openExternalIntent(Uri uri) {
        if (uri == null) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException ignored) {
            Runnable showToast = () -> {
                if (!activityDestroyed && !isFinishing()) {
                    Toast.makeText(MainActivity.this, "لا يوجد تطبيق لفتح هذا الرابط", Toast.LENGTH_SHORT).show();
                }
            };
            if (Looper.myLooper() == Looper.getMainLooper()) {
                showToast.run();
            } else {
                mainHandler.post(showToast);
            }
        } catch (SecurityException ignored) {
        } catch (Exception ignored) {}
    }

    private void requestAppPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            List<String> perms = new ArrayList<>();
            if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.ACCESS_FINE_LOCATION);
                perms.add(Manifest.permission.ACCESS_COARSE_LOCATION);
            }
            if (Build.VERSION.SDK_INT >= 33) {
                if (checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
                    perms.add("android.permission.POST_NOTIFICATIONS");
                }
            }
            if (!perms.isEmpty()) {
                requestPermissions(perms.toArray(new String[0]), 1001);
                return;
            }
        }
        requestBatteryExemption();
    }

    private void requestBatteryExemption() {
        if (batteryExemptionPrompted || activityDestroyed || isFinishing() || isDestroyed()) return;
        batteryExemptionPrompted = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                    Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    i.setData(Uri.parse("package:" + getPackageName()));
                    startActivity(i);
                }
            } catch (Exception ignored) {}
        }
    }

    private boolean hasFineLocation() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private void startServiceCompat(Intent svc) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(svc);
            } else {
                startService(svc);
            }
        } catch (Exception e) {
            Log.w(TAG, "Unable to start CaptainService (" + e.getClass().getSimpleName() + "): " + e.getMessage());
        }
    }

    private void promoteLocationServiceIfEligible() {
        SharedPreferences prefs = getSharedPreferences("panther_prefs", MODE_PRIVATE);
        boolean online = prefs.getBoolean("online", false);
        String token = prefs.getString("token", "");
        String serverUrl = CaptainService.normalizeTrustedServerOrigin(prefs.getString("server_url", ""));
        if (!online || token == null || token.isEmpty() || serverUrl == null) {
            return;
        }
        Intent svc = new Intent(this, CaptainService.class);
        if (activityVisible && hasFineLocation()) {
            svc.setAction(CaptainService.ACTION_START_FOREGROUND_LOCATION);
        } else {
            svc.setAction(CaptainService.ACTION_START_DATASYNC);
        }
        startServiceCompat(svc);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == 1001) {
            if (activityVisible) {
                promoteLocationServiceIfEligible();
            }
            requestBatteryExemption();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        activityVisible = true;
        CaptainService.setUiInForeground(true);
        promoteLocationServiceIfEligible();
        if (webView != null) {
            webView.onResume();
            webView.evaluateJavascript("window.dispatchEvent(new Event('visibilitychange'));", null);
        }
    }

    @Override
    protected void onPause() {
        activityVisible = false;
        CaptainService.setUiInForeground(false);
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        activityDestroyed = true;
        lastKnownWebViewUrl = null;
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) {
            Api33BackHelper.unregister(this, backCallback);
            backCallback = null;
        }
        WebView wv = webView;
        webView = null;
        if (wv != null) {
            try {
                wv.stopLoading();
                wv.removeJavascriptInterface("PantherNative");
                wv.setWebChromeClient(null);
                wv.setWebViewClient(new WebViewClient());
                ViewParent parent = wv.getParent();
                if (parent instanceof ViewGroup) {
                    ((ViewGroup) parent).removeView(wv);
                }
                wv.removeAllViews();
                wv.destroy();
            } catch (Exception ignored) {}
        }
        super.onDestroy();
    }

    private String guessMime(String path) {
        String p = path.toLowerCase(Locale.ROOT);
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js") || p.endsWith(".mjs")) return "application/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".json") || p.endsWith(".webmanifest")) return "application/json";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".woff2")) return "font/woff2";
        if (p.endsWith(".woff")) return "font/woff";
        if (p.endsWith(".ttf")) return "font/ttf";
        return "application/octet-stream";
    }

    private void handleBackNavigation() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            moveTaskToBack(true);
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (Build.VERSION.SDK_INT < 33 && keyCode == KeyEvent.KEYCODE_BACK && event != null && event.getRepeatCount() == 0) {
            event.startTracking();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (Build.VERSION.SDK_INT < 33 && keyCode == KeyEvent.KEYCODE_BACK && event != null && event.isTracking() && !event.isCanceled()) {
            handleBackNavigation();
            return true;
        }
        return super.onKeyUp(keyCode, event);
    }
}
