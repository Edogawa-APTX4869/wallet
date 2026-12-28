package com.alqubaiti.wallet;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;

import org.json.JSONObject;

/**
 * Shared snapshot storage & PendingIntent helper for Wallet's Android home screen AppWidgets.
 */
public final class WalletWidgetStore {

    private static final String PREFS_NAME = "wallet_widget_snapshot";
    private static final String KEY_PAYLOAD = "snapshot_json";

    private WalletWidgetStore() {
    }

    public static void saveSnapshot(Context context, String payloadJson) {
        if (context == null || payloadJson == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(KEY_PAYLOAD, payloadJson).apply();
    }

    public static void clearSnapshot(Context context) {
        if (context == null) return;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().remove(KEY_PAYLOAD).apply();
    }

    public static JSONObject readSnapshot(Context context) {
        if (context == null) return new JSONObject();
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String raw = prefs.getString(KEY_PAYLOAD, null);
        if (raw == null || raw.trim().isEmpty()) {
            return new JSONObject();
        }
        try {
            return new JSONObject(raw);
        } catch (Exception ignored) {
            return new JSONObject();
        }
    }

    public static PendingIntent buildDeepLinkIntent(Context context, int requestCode, String deepLinkUri) {
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(deepLinkUri));
        intent.setClass(context, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getActivity(context, requestCode, intent, flags);
    }

    public static void refreshAllWidgets(Context context) {
        if (context == null) return;
        AppWidgetManager mgr = AppWidgetManager.getInstance(context);
        if (mgr == null) return;

        int[] exchangeIds = mgr.getAppWidgetIds(new ComponentName(context, WalletExchangeWidgetProvider.class));
        if (exchangeIds != null && exchangeIds.length > 0) {
            WalletExchangeWidgetProvider.updateAll(context, mgr, exchangeIds);
        }

        int[] summaryIds = mgr.getAppWidgetIds(new ComponentName(context, WalletSummaryWidgetProvider.class));
        if (summaryIds != null && summaryIds.length > 0) {
            WalletSummaryWidgetProvider.updateAll(context, mgr, summaryIds);
        }

        int[] quickIds = mgr.getAppWidgetIds(new ComponentName(context, WalletQuickActionsWidgetProvider.class));
        if (quickIds != null && quickIds.length > 0) {
            WalletQuickActionsWidgetProvider.updateAll(context, mgr, quickIds);
        }
    }
}
