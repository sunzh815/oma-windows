package oma;

import android.os.Bundle;

public final class Receipt {
    public static boolean verified(String state) { return "confirmed".equals(state); }
    public static boolean verified(Bundle evidence) {
        return evidence != null && verified(evidence.getString("state"));
    }
    public static void main(String[] args) {
        if (!verified("confirmed") || verified("launched")) throw new AssertionError("unexpected receipt");
    }
}
