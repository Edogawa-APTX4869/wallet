package com.alqubaiti.wallet;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.widget.RemoteViews;

import org.json.JSONObject;

/**
 * Android Home Screen Widget (4x2) displaying total Wallet balance, 30-day earned & spent
 * summary, and 1-tap Expense / Transfer / Exchange actions.
 */
public class WalletSummaryWidgetProvider extends AppWidgetProvider {

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        updateAll(context, appWidgetManager, appWidgetIds);
    }

    public static void updateAll(Context context, AppWidgetManager manager, int[] widgetIds) {
        JSONObject snap = WalletWidgetStore.readSnapshot(context);
        boolean hideBalances = snap.optBoolean("hideBalances", false);
        String total = snap.optString("totalBalanceText", "").trim();
        String earned = snap.optString("earned30dText", "").trim();
        String spent = snap.optString("spent30dText", "").trim();
        String updated = snap.optString("updatedAtLabel", "Tap to open").trim();

        String displayTotal = hideBalances ? "\u2022\u2022\u2022\u2022" : (total.isEmpty() ? "Open Wallet" : total);
        String displayEarned = hideBalances ? "\u2022\u2022\u2022" : (earned.isEmpty() ? "\u2014" : earned);
        String displaySpent = hideBalances ? "\u2022\u2022\u2022" : (spent.isEmpty() ? "\u2014" : spent);

        for (int widgetId : widgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_summary);
            views.setTextViewText(R.id.widget_summary_balance, displayTotal);
            views.setTextViewText(R.id.widget_summary_earned, displayEarned);
            views.setTextViewText(R.id.widget_summary_spent, displaySpent);
            views.setTextViewText(
                    R.id.widget_summary_updated,
                    updated.isEmpty() ? "Tap to open" : updated
            );

            views.setOnClickPendingIntent(
                    R.id.widget_summary_root,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4200, "com.alqubaiti.wallet://app/")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_summary_btn_expense,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4201, "com.alqubaiti.wallet://app/new?type=withdrawal")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_summary_btn_transfer,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4202, "com.alqubaiti.wallet://app/new?type=transfer")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_summary_btn_exchange,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4203, "com.alqubaiti.wallet://app/exchange")
            );

            manager.updateAppWidget(widgetId, views);
        }
    }
}
