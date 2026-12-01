package com.arkmax.remote;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.view.WindowInsets;
import android.widget.FrameLayout;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.IOException;

public class MainActivity extends Activity {
    // Assets are served from a fake https origin so the page is a secure context (camera + WebCrypto need it).
    static final String ORIGIN = "https://arkmax.local/";
    static final String ALERTS = "alerts";
    private WebView web;
    private PermissionRequest pendingCamera;
    private int alertId = 100;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(ALERTS, "Agent alerts", NotificationManager.IMPORTANCE_HIGH));
        nm.createNotificationChannel(new NotificationChannel(LiveService.CHANNEL, "Live agent output", NotificationManager.IMPORTANCE_LOW));
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // keeps pairings between launches
        s.setMediaPlaybackRequiresUserGesture(false);
        web.setBackgroundColor(0xFF0B0B0B);
        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (!u.toString().startsWith(ORIGIN)) return null;
                String path = u.getPath() == null || u.getPath().equals("/") ? "index.html" : u.getPath().substring(1);
                try {
                    return new WebResourceResponse(mime(path), "utf-8", getAssets().open(path));
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, null);
                }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest req) {
                if (!req.getOrigin().toString().startsWith(ORIGIN)) { req.deny(); return; }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    req.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    pendingCamera = req;
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, 2);
                }
            }
        });
        web.loadUrl(ORIGIN + "index.html");

        // Android 15+ draws apps edge to edge: keep content clear of the status bar, nav bar, cutout and keyboard.
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF0B0B0B);
        root.addView(web, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets b = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(b.left, b.top, b.right, b.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(root);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        if (code == 2 && pendingCamera != null) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
                pendingCamera.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
            } else {
                pendingCamera.deny();
            }
            pendingCamera = null;
        }
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("goBack()", v -> {
            if (!"true".equals(v)) moveTaskToBack(true); // keep the connection alive instead of finishing
        });
    }

    static String mime(String p) {
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js")) return "application/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".woff2")) return "font/woff2";
        return "application/octet-stream";
    }

    PendingIntent openApp() {
        Intent i = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_IMMUTABLE);
    }

    class Bridge {
        // Loud one-off alert: agent needs input or finished.
        @JavascriptInterface
        public void notify(String title, String body) {
            Notification n = new Notification.Builder(MainActivity.this, ALERTS)
                    .setSmallIcon(R.drawable.ic_stat)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setContentIntent(openApp())
                    .setAutoCancel(true)
                    .build();
            getSystemService(NotificationManager.class).notify(alertId++, n);
        }

        // Quiet ongoing notification that updates with the latest output line while agents run.
        // It belongs to a foreground service so Android keeps the relay connection alive in the background.
        @JavascriptInterface
        public void live(String title, String body) {
            Intent i = new Intent(MainActivity.this, LiveService.class).putExtra("title", title).putExtra("body", body);
            startForegroundService(i);
        }

        @JavascriptInterface
        public void liveStop() {
            stopService(new Intent(MainActivity.this, LiveService.class));
        }

        @JavascriptInterface
        public String deviceName() {
            return Build.MANUFACTURER + " " + Build.MODEL;
        }
    }
}
