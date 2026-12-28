package com.alqubaiti.wallet;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.net.Uri;
import android.widget.RemoteViews;

import org.json.JSONObject;

/**
 * Compact 4x1 Android Home Screen Quick Actions Bar for 1-tap Expense, Income, Transfer & Exchange.
 * When an active travel currency is selected in Wallet, Expense & Exchange pre-target it smoothly.
 */
public class WalletQuickActionsWidgetProvider extends AppWidgetProvider {

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        updateAll(context, appWidgetManager, appWidgetIds);
    }

    public static void updateAll(Context context, AppWidgetManager manager, int[] widgetIds) {
        JSONObject snap = WalletWidgetStore.readSnapshot(context);
        String travel = snap.optString("travelCurrency", "").trim();
        String topForeign = snap.optString("topForeignCode", "").trim();
        String activeForeign = !travel.isEmpty() ? travel : topForeign;

        String expenseUri = travel.isEmpty()
                ? "com.alqubaiti.wallet://app/new?type=withdrawal"
                : "com.alqubaiti.wallet://app/new?type=withdrawal&foreignCode=" + Uri.encode(travel);
        String exchangeUri = activeForeign.isEmpty()
                ? "com.alqubaiti.wallet://app/exchange"
                : "com.alqubaiti.wallet://app/exchange?to=" + Uri.encode(activeForeign);

        for (int widgetId : widgetIds) {
            int reqBase = 20000 + (Math.abs(widgetId) + 1) * 10;
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_quick_actions);
            views.setTextViewText(
                    R.id.widget_quick_expense,
                    travel.isEmpty() ? "- Expense" : "- " + travel
            );
            views.setOnClickPendingIntent(
                    R.id.widget_quick_expense,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 1, expenseUri)
            );
            views.setOnClickPendingIntent(
                    R.id.widget_quick_income,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 2, "com.alqubaiti.wallet://app/new?type=deposit")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_quick_transfer,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 3, "com.alqubaiti.wallet://app/new?type=transfer")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_quick_exchange,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 4, exchangeUri)
            );
            manager.updateAppWidget(widgetId, views);
        }
    }
}
