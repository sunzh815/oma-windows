import 'package:flutter_test/flutter_test.dart';
import 'package:oma_receipts/receipt.dart';

void main() {
  test('launch alone cannot verify a session', () {
    expect(confirmed('launched'), isFalse);
    expect(confirmed('confirmed'), isTrue);
  });
}
