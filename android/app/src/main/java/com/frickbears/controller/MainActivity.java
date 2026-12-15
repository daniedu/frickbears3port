package com.frickbears.controller;

import android.app.Activity;
import android.os.Bundle;
import android.view.InputDevice;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

/**
 * Minimal WebView host for the Frickbears 3 web port.
 *
 * The page loads from GitHub Pages (small shell; big assets come from jsDelivr as in
 * the upstream port). Gamepad input is forwarded to gamepad.js in two ways:
 *   1. the page can read navigator.getGamepads() itself (browser path), and
 *   2. this Activity captures Android InputDevice events and calls
 *      window.__fbGamepad.fromNative(state) (native path, used when WebView has no
 *      Gamepad API support, e.g. some Bluetooth pads / Droid Deck builds).
 */
public class MainActivity extends Activity {

    private static final int A = 0, B = 1, X = 2, Y = 3;
    private static final int LB = 4, RB = 5, LT = 6, RT = 7;
    private static final int BACK = 8, START = 9;
    private static final int UP = 10, DOWN = 11, LEFT = 12, RIGHT = 13;

    private WebView web;
    private final boolean[] btn = new boolean[14];
    private float lx, ly, rx, ry, lt, rt;
    private String deviceName = "";
    private long lastBack;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView v, String url) {
                // Probe the actual GL backend WebView picked; software (SwiftShader) is very slow.
                v.evaluateJavascript("setTimeout(function(){var c=document.getElementById('canvas');" +
                    "var g=c&&(c.getContext('webgl2')||c.getContext('webgl'));" +
                    "var e=g&&g.getExtension('WEBGL_debug_renderer_info');" +
                    "console.log('[fb-perf] renderer='+(e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):'unknown')" +
                    "+' vendor='+(e?g.getParameter(e.UNMASKED_VENDOR_WEBGL):'?'))},6000)", null);
            }
        });
        web.setWebChromeClient(new WebChromeClient());
        web.setFocusable(true);
        web.requestFocus();

        String url = getIntent().getStringExtra("url");
        if (url == null || url.length() == 0) url = BuildConfig.GAME_URL;
        web.loadUrl(url);
    }

    private static boolean gamepadSource(int source) {
        int mask = InputDevice.SOURCE_GAMEPAD | InputDevice.SOURCE_JOYSTICK;
        return (source & mask) != 0;
    }

    private static int mapKey(int code) {
        switch (code) {
            case KeyEvent.KEYCODE_BUTTON_A:
            case KeyEvent.KEYCODE_DPAD_CENTER: return A;
            case KeyEvent.KEYCODE_BUTTON_B: return B;
            case KeyEvent.KEYCODE_BUTTON_X: return X;
            case KeyEvent.KEYCODE_BUTTON_Y: return Y;
            case KeyEvent.KEYCODE_BUTTON_L1: return LB;
            case KeyEvent.KEYCODE_BUTTON_R1: return RB;
            case KeyEvent.KEYCODE_BUTTON_L2: return LT;
            case KeyEvent.KEYCODE_BUTTON_R2: return RT;
            case KeyEvent.KEYCODE_BUTTON_SELECT: return BACK;
            case KeyEvent.KEYCODE_BUTTON_START: return START;
            case KeyEvent.KEYCODE_DPAD_UP: return UP;
            case KeyEvent.KEYCODE_DPAD_DOWN: return DOWN;
            case KeyEvent.KEYCODE_DPAD_LEFT: return LEFT;
            case KeyEvent.KEYCODE_DPAD_RIGHT: return RIGHT;
            default: return -1;
        }
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent e) {
        int idx = mapKey(e.getKeyCode());
        if (idx >= 0 && gamepadSource(e.getSource())) {
            if (e.getDevice() != null && e.getDevice().getName() != null) {
                deviceName = e.getDevice().getName();
            }
            btn[idx] = e.getAction() == KeyEvent.ACTION_DOWN;
            send();
            return true;
        }
        return super.dispatchKeyEvent(e);
    }

    private static float axis(MotionEvent e, int primary, int fallback) {
        float v = e.getAxisValue(primary);
        if (v == 0f) v = e.getAxisValue(fallback);
        return v;
    }

    @Override
    public boolean dispatchGenericMotionEvent(MotionEvent e) {
        if (!gamepadSource(e.getSource())) return super.dispatchGenericMotionEvent(e);
        if (e.getDevice() != null && e.getDevice().getName() != null) {
            deviceName = e.getDevice().getName();
        }

        lx = e.getAxisValue(MotionEvent.AXIS_X);
        ly = e.getAxisValue(MotionEvent.AXIS_Y);
        rx = axis(e, MotionEvent.AXIS_Z, MotionEvent.AXIS_RX);
        ry = axis(e, MotionEvent.AXIS_RZ, MotionEvent.AXIS_RY);
        lt = axis(e, MotionEvent.AXIS_LTRIGGER, MotionEvent.AXIS_BRAKE);
        rt = axis(e, MotionEvent.AXIS_RTRIGGER, MotionEvent.AXIS_GAS);

        // Some pads report the D-pad on a hat axis instead of key events.
        float hx = e.getAxisValue(MotionEvent.AXIS_HAT_X);
        float hy = e.getAxisValue(MotionEvent.AXIS_HAT_Y);
        if (hx != 0f || hy != 0f) {
            btn[LEFT] = hx < -0.5f;
            btn[RIGHT] = hx > 0.5f;
            btn[UP] = hy < -0.5f;
            btn[DOWN] = hy > 0.5f;
        }
        send();
        return true;
    }

    private void send() {
        try {
            JSONObject b = new JSONObject();
            b.put("a", btn[A]); b.put("b", btn[B]); b.put("x", btn[X]); b.put("y", btn[Y]);
            b.put("lb", btn[LB]); b.put("rb", btn[RB]);
            b.put("lt", btn[LT]); b.put("rt", btn[RT]);
            b.put("back", btn[BACK]); b.put("start", btn[START]);
            b.put("up", btn[UP]); b.put("down", btn[DOWN]);
            b.put("left", btn[LEFT]); b.put("right", btn[RIGHT]);

            JSONObject s = new JSONObject();
            s.put("lx", lx); s.put("ly", ly); s.put("rx", rx); s.put("ry", ry);
            s.put("lt", Math.max(lt, btn[LT] ? 1f : 0f));
            s.put("rt", Math.max(rt, btn[RT] ? 1f : 0f));
            s.put("buttons", b);
            s.put("device", deviceName);

            final String js = "if(window.__fbGamepad)window.__fbGamepad.fromNative(" + s.toString() + ");";
            web.evaluateJavascript(js, null);
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onBackPressed() {
        long now = System.currentTimeMillis();
        if (now - lastBack < 2000) {
            super.onBackPressed();
            return;
        }
        lastBack = now;
        Toast.makeText(this, "Press back again to exit", Toast.LENGTH_SHORT).show();
    }
}
