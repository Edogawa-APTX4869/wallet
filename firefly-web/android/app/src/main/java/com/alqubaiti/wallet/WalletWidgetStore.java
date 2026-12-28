package com.alqubaiti.wallet;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONObject;

import java.math.BigDecimal;
import java.math.MathContext;
import java.math.RoundingMode;
import java.text.DecimalFormat;
import java.text.DecimalFormatSymbols;
import java.util.Locale;

/**
 * Shared snapshot storage, per-widget interactive state, live market rate math,
 * and PendingIntent helpers for Wallet's Android home screen AppWidgets.
 */
public final class WalletWidgetStore {

    private static final String PREFS_NAME = "wallet_widget_snapshot";
    private static final String KEY_PAYLOAD = "snapshot_json";
    private static final String UI_PREFS_NAME = "wallet_widget_ui";

    private WalletWidgetStore() {
    }

    public static void saveSnapshot(Context context, String payloadJson) {
        if (context == null || payloadJson == null) return;
        try {
            JSONObject incoming = new JSONObject(payloadJson);
            if (incoming.has("hideBalances")) {
                boolean appHide = incoming.optBoolean("hideBalances", false);
                SharedPreferences ui = context.getSharedPreferences(UI_PREFS_NAME, Context.MODE_PRIVATE);
                boolean hadLastAppHide = ui.contains("last_app_hide");
                boolean prevAppHide = ui.getBoolean("last_app_hide", false);
                SharedPreferences.Editor ed = ui.edit().putBoolean("last_app_hide", appHide);
                if (!hadLastAppHide || prevAppHide != appHide) {
                    // Sync widget privacy overrides when app-level privacy setting explicitly changes
                    for (String key : new java.util.ArrayList<>(ui.getAll().keySet())) {
                        if (key.startsWith("sum_hide_")) {
                            ed.remove(key);
                        }
                    }
                }
                ed.apply();
            }
        } catch (Exception ignored) {
        }
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(KEY_PAYLOAD, payloadJson).apply();
    }

    public static void clearSnapshot(Context context) {
        if (context == null) return;
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().remove(KEY_PAYLOAD).apply();
        context.getSharedPreferences(UI_PREFS_NAME, Context.MODE_PRIVATE).edit().clear().apply();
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

    // ---- Per-Widget UI Interaction State ----

    private static SharedPreferences uiPrefs(Context context) {
        return context.getSharedPreferences(UI_PREFS_NAME, Context.MODE_PRIVATE);
    }

    public static int getExchangePage(Context context, int widgetId) {
        return Math.max(0, uiPrefs(context).getInt("ex_page_" + widgetId, 0));
    }

    public static void setExchangePage(Context context, int widgetId, int page) {
        uiPrefs(context).edit().putInt("ex_page_" + widgetId, Math.max(0, page)).apply();
    }

    public static int getExchangeSelectedIdx(Context context, int widgetId) {
        return Math.max(0, uiPrefs(context).getInt("ex_sel_" + widgetId, 0));
    }

    public static void setExchangeSelectedIdx(Context context, int widgetId, int idx) {
        uiPrefs(context).edit().putInt("ex_sel_" + widgetId, Math.max(0, idx)).apply();
    }

    public static boolean isExchangeFlipped(Context context, int widgetId) {
        return uiPrefs(context).getBoolean("ex_flip_" + widgetId, false);
    }

    public static void setExchangeFlipped(Context context, int widgetId, boolean flipped) {
        uiPrefs(context).edit().putBoolean("ex_flip_" + widgetId, flipped).apply();
    }

    public static int getExchangeTier(Context context, int widgetId) {
        return uiPrefs(context).getInt("ex_tier_" + widgetId, 0);
    }

    public static void setExchangeTier(Context context, int widgetId, int tier) {
        uiPrefs(context).edit().putInt("ex_tier_" + widgetId, tier & 1).apply();
    }

    public static String getSummaryPeriod(Context context, int widgetId) {
        String p = uiPrefs(context).getString("sum_period_" + widgetId, "30d");
        return "7d".equals(p) ? "7d" : "30d";
    }

    public static void setSummaryPeriod(Context context, int widgetId, String period) {
        uiPrefs(context).edit().putString("sum_period_" + widgetId, "7d".equals(period) ? "7d" : "30d").apply();
    }

    public static boolean isEffectiveSummaryHidden(Context context, int widgetId, boolean appHideBalances) {
        int overrideVal = uiPrefs(context).getInt("sum_hide_" + widgetId, -1);
        if (overrideVal == 0) return false;
        if (overrideVal == 1) return true;
        return appHideBalances;
    }

    public static void setSummaryHideOverride(Context context, int widgetId, boolean hide) {
        uiPrefs(context).edit().putInt("sum_hide_" + widgetId, hide ? 1 : 0).apply();
    }

    // ---- Live Market Refresh inside Java for Home Screen Widget ----

    public static boolean applyLiveMarketRates(Context context, String baseCode, JSONObject apiRates, String updatedLabel) {
        if (context == null || apiRates == null) return false;
        try {
            JSONObject snap = readSnapshot(context);
            JSONArray rates = snap.optJSONArray("rates");
            if (rates != null) {
                for (int i = 0; i < rates.length(); i++) {
                    JSONObject item = rates.optJSONObject(i);
                    if (item == null) continue;
                    String source = item.optString("source", "");
                    // Preserve explicit Firefly III user-stored rates; update live market-backed rows
                    if ("Firefly".equalsIgnoreCase(source)) continue;

                    String from = item.optString("from", "").trim().toUpperCase(Locale.ROOT);
                    String to = item.optString("to", "").trim().toUpperCase(Locale.ROOT);
                    if (from.isEmpty() || to.isEmpty()) continue;

                    Double rateVal = resolveCrossRate(baseCode, apiRates, from, to);
                    if (rateVal == null || rateVal <= 0d || Double.isNaN(rateVal) || Double.isInfinite(rateVal)) {
                        continue;
                    }

                    int fromDec = item.optInt("fromDecimals", 2);
                    int toDec = item.optInt("toDecimals", 2);
                    BigDecimal rateBd = BigDecimal.valueOf(rateVal);
                    BigDecimal invBd = BigDecimal.ONE.divide(rateBd, new MathContext(10, RoundingMode.HALF_UP));

                    item.put("source", "Market");
                    item.put("date", "Market");
                    item.put("rateNum", rateBd.round(new MathContext(8, RoundingMode.HALF_UP)).stripTrailingZeros().toPlainString());
                    item.put("invRateNum", invBd.round(new MathContext(8, RoundingMode.HALF_UP)).stripTrailingZeros().toPlainString());
                    item.put("rateText", "1 " + from + " = " + formatRate(rateBd) + " " + to);
                    item.put("inverseText", "1 " + to + " = " + formatRate(invBd) + " " + from);

                    String[] fwdQuick = buildQuickRefLines(from, to, rateBd, toDec);
                    String[] invQuick = buildQuickRefLines(to, from, invBd, fromDec);
                    item.put("quickRefText", fwdQuick[0]);
                    item.put("quickRefAltText", fwdQuick[1]);
                    item.put("invQuickRefText", invQuick[0]);
                    item.put("invQuickRefAltText", invQuick[1]);
                    item.put("quick10", formatConverted(BigDecimal.valueOf(10).multiply(rateBd), toDec) + " " + to);
                    item.put("quick50", formatConverted(BigDecimal.valueOf(50).multiply(rateBd), toDec) + " " + to);
                    item.put("quick100", formatConverted(BigDecimal.valueOf(100).multiply(rateBd), toDec) + " " + to);
                }
            }
            if (updatedLabel != null && !updatedLabel.isEmpty()) {
                snap.put("updatedAtLabel", updatedLabel);
            }
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_PAYLOAD, snap.toString())
                    .apply();
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    public static void updateUpdatedLabel(Context context, String label) {
        if (context == null || label == null) return;
        try {
            JSONObject snap = readSnapshot(context);
            snap.put("updatedAtLabel", label);
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_PAYLOAD, snap.toString())
                    .apply();
        } catch (Exception ignored) {
        }
    }

    private static Double resolveCrossRate(String baseCode, JSONObject apiRates, String from, String to) {
        if (from.equals(to)) return 1.0d;
        double fromPerBase = from.equalsIgnoreCase(baseCode) ? 1.0d : apiRates.optDouble(from, -1d);
        double toPerBase = to.equalsIgnoreCase(baseCode) ? 1.0d : apiRates.optDouble(to, -1d);
        if (fromPerBase <= 0d || toPerBase <= 0d) return null;
        return toPerBase / fromPerBase;
    }

    private static String[] buildQuickRefLines(String from, String to, BigDecimal rate, int toDec) {
        int[] stdTiers;
        int[] altTiers;
        if (rate.compareTo(new BigDecimal("0.01")) < 0) {
            stdTiers = new int[]{1000, 5000, 10000};
            altTiers = new int[]{25000, 50000, 100000};
        } else if (rate.compareTo(new BigDecimal("0.08")) < 0) {
            stdTiers = new int[]{100, 500, 1000};
            altTiers = new int[]{2500, 5000, 10000};
        } else {
            stdTiers = new int[]{10, 50, 100};
            altTiers = new int[]{250, 500, 1000};
        }
        return new String[]{
                formatQuickTier(from, to, rate, toDec, stdTiers),
                formatQuickTier(from, to, rate, toDec, altTiers)
        };
    }

    private static String formatQuickTier(String from, String to, BigDecimal rate, int toDec, int[] tiers) {
        return formatInt(tiers[0]) + " " + from + " = " + formatConverted(BigDecimal.valueOf(tiers[0]).multiply(rate), toDec) + " " + to
                + "  \u00b7  " + formatInt(tiers[1]) + " = " + formatConverted(BigDecimal.valueOf(tiers[1]).multiply(rate), toDec) + " " + to
                + "  \u00b7  " + formatInt(tiers[2]) + " = " + formatConverted(BigDecimal.valueOf(tiers[2]).multiply(rate), toDec) + " " + to;
    }

    private static String formatInt(int val) {
        DecimalFormat df = new DecimalFormat("#,##0", DecimalFormatSymbols.getInstance(Locale.US));
        return df.format(val);
    }

    private static String formatConverted(BigDecimal val, int decimals) {
        int dec = Math.max(0, Math.min(6, decimals));
        StringBuilder pattern = new StringBuilder("#,##0");
        if (dec > 0) {
            pattern.append('.');
            for (int i = 0; i < dec; i++) pattern.append('0');
        }
        DecimalFormat df = new DecimalFormat(pattern.toString(), DecimalFormatSymbols.getInstance(Locale.US));
        return df.format(val.setScale(dec, RoundingMode.HALF_UP));
    }

    private static String formatRate(BigDecimal rate) {
        if (rate.compareTo(BigDecimal.ZERO) <= 0) return "0";
        BigDecimal rounded = rate.round(new MathContext(6, RoundingMode.HALF_UP)).stripTrailingZeros();
        return rounded.toPlainString();
    }

    // ---- PendingIntent Helpers ----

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

    public static PendingIntent buildBroadcastIntent(
            Context context,
            Class<?> receiverClass,
            String action,
            int widgetId,
            int requestCode,
            int extraIntKey,
            boolean useExtraInt
    ) {
        Intent intent = new Intent(context, receiverClass);
        intent.setComponent(new ComponentName(context, receiverClass));
        intent.setAction(action);
        intent.putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId);
        if (useExtraInt) {
            intent.putExtra("row_index", extraIntKey);
        }
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getBroadcast(context, requestCode, intent, flags);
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
