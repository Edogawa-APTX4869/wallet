package com.alqubaiti.wallet;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONObject;

/**
 * Interactive Android Home Screen Widget (4x2) displaying total Wallet balance,
 * 30d / 7d earned & spent summary (with in-place period toggle), privacy mask toggle,
 * and 1-tap Expense / Transfer / Exchange actions.
 */
public class WalletSummaryWidgetProvider extends AppWidgetProvider {

    public static final String ACTION_TOGGLE_PRIVACY = "com.alqubaiti.wallet.widget.SUMMARY_TOGGLE_PRIVACY";
    public static final String ACTION_TOGGLE_PERIOD = "com.alqubaiti.wallet.widget.SUMMARY_TOGGLE_PERIOD";

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        updateAll(context, appWidgetManager, appWidgetIds);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (intent == null || intent.getAction() == null) return;
        AppWidgetManager mgr = AppWidgetManager.getInstance(context);
        if (mgr == null) return;

        int widgetId = intent.getIntExtra(
                AppWidgetManager.EXTRA_APPWIDGET_ID,
                AppWidgetManager.INVALID_APPWIDGET_ID
        );
        if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID) return;

        if (ACTION_TOGGLE_PRIVACY.equals(intent.getAction())) {
            JSONObject snap = WalletWidgetStore.readSnapshot(context);
            boolean appHide = snap.optBoolean("hideBalances", false);
            boolean currentHidden = WalletWidgetStore.isEffectiveSummaryHidden(context, widgetId, appHide);
            WalletWidgetStore.setSummaryHideOverride(context, widgetId, !currentHidden);
            updateAll(context, mgr, new int[]{widgetId});
        } else if (ACTION_TOGGLE_PERIOD.equals(intent.getAction())) {
            String cur = WalletWidgetStore.getSummaryPeriod(context, widgetId);
            WalletWidgetStore.setSummaryPeriod(context, widgetId, "30d".equals(cur) ? "7d" : "30d");
            updateAll(context, mgr, new int[]{widgetId});
        }
    }

    public static void updateAll(Context context, AppWidgetManager manager, int[] widgetIds) {
        JSONObject snap = WalletWidgetStore.readSnapshot(context);
        boolean appHideBalances = snap.optBoolean("hideBalances", false);
        String total = snap.optString("totalBalanceText", "").trim();
        String earned30 = snap.optString("earned30dText", "").trim();
        String spent30 = snap.optString("spent30dText", "").trim();
        String net30 = snap.optString("net30dText", "").trim();
        String earned7 = snap.optString("earned7dText", "").trim();
        String spent7 = snap.optString("spent7dText", "").trim();
        String net7 = snap.optString("net7dText", "").trim();
        String updated = snap.optString("updatedAtLabel", "Tap to open").trim();

        for (int widgetId : widgetIds) {
            int reqBase = 10000 + (Math.abs(widgetId) + 1) * 30;
            boolean hidden = WalletWidgetStore.isEffectiveSummaryHidden(context, widgetId, appHideBalances);
            String period = WalletWidgetStore.getSummaryPeriod(context, widgetId);
            boolean is7d = "7d".equals(period);

            String earnedRaw = is7d && !earned7.isEmpty() ? earned7 : earned30;
            String spentRaw = is7d && !spent7.isEmpty() ? spent7 : spent30;
            String netRaw = is7d && !net7.isEmpty() ? net7 : net30;

            String displayTotal = hidden ? "\u2022\u2022\u2022\u2022" : (total.isEmpty() ? "Open Wallet" : total);
            String displayEarned = hidden ? "\u2022\u2022\u2022" : (earnedRaw.isEmpty() ? "\u2014" : earnedRaw);
            String displaySpent = hidden ? "\u2022\u2022\u2022" : (spentRaw.isEmpty() ? "\u2014" : spentRaw);

            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_summary);
            views.setTextViewText(R.id.widget_summary_balance, displayTotal);
            views.setTextViewText(R.id.widget_summary_earned_label, is7d ? "Earned (7d)" : "Earned (30d)");
            views.setTextViewText(R.id.widget_summary_spent_label, is7d ? "Spent (7d)" : "Spent (30d)");
            views.setTextViewText(R.id.widget_summary_earned, displayEarned);
            views.setTextViewText(R.id.widget_summary_spent, displaySpent);
            views.setTextViewText(R.id.widget_summary_period_btn, is7d ? "7d" : "30d");
            views.setTextViewText(R.id.widget_summary_privacy_btn, hidden ? "Show" : "Hide");
            views.setInt(
                    R.id.widget_summary_privacy_btn,
                    "setBackgroundResource",
                    hidden ? R.drawable.widget_surface_pill : R.drawable.widget_accent_soft_pill
            );
            views.setTextViewText(
                    R.id.widget_summary_updated,
                    updated.isEmpty() ? "Tap to open" : updated
            );

            if (!hidden && !netRaw.isEmpty()) {
                views.setViewVisibility(R.id.widget_summary_net, View.VISIBLE);
                views.setTextViewText(
                        R.id.widget_summary_net,
                        "Net (" + (is7d ? "7d" : "30d") + "): " + netRaw
                );
            } else {
                views.setViewVisibility(R.id.widget_summary_net, View.GONE);
            }

            // Broadcast interactive controls
            views.setOnClickPendingIntent(
                    R.id.widget_summary_period_btn,
                    WalletWidgetStore.buildBroadcastIntent(
                            context,
                            WalletSummaryWidgetProvider.class,
                            ACTION_TOGGLE_PERIOD,
                            widgetId,
                            reqBase + 1,
                            0,
                            false
                    )
            );
            views.setOnClickPendingIntent(
                    R.id.widget_summary_privacy_btn,
                    WalletWidgetStore.buildBroadcastIntent(
                            context,
                            WalletSummaryWidgetProvider.class,
                            ACTION_TOGGLE_PRIVACY,
                            widgetId,
                            reqBase + 2,
                            0,
                            false
                    )
            );

            // Deep links
            views.setOnClickPendingIntent(
                    R.id.widget_summary_root,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 10, "com.alqubaiti.wallet://app/")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_summary_btn_expense,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 11, "com.alqubaiti.wallet://app/new?type=withdrawal")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_summary_btn_transfer,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 12, "com.alqubaiti.wallet://app/new?type=transfer")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_summary_btn_exchange,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 13, "com.alqubaiti.wallet://app/exchange")
            );

            manager.updateAppWidget(widgetId, views);
        }
    }
}
