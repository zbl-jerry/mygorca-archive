import XCTest
@testable import OrcaComputerUseMacOSCore

final class BatchRunCancellationTests: XCTestCase {
    func testStopReachesOnlyTheRunItNames() {
        let cancellation = BatchRunCancellation()

        // A stop sent before its batch starts still stops that batch, and no other.
        XCTAssertFalse(cancellation.cancel(runId: "late"))
        cancellation.begin(runId: "other")
        XCTAssertFalse(cancellation.isCancelled)
        XCTAssertFalse(cancellation.cancel(runId: "late-2"))
        XCTAssertFalse(cancellation.isCancelled)
        cancellation.end()

        cancellation.begin(runId: "late")
        XCTAssertTrue(cancellation.isCancelled)
        XCTAssertFalse(cancellation.sleep(milliseconds: 1_000))
        cancellation.end()

        // A stop without an id stops whatever runs now, and is forgotten when that batch ends.
        cancellation.begin(runId: "a")
        XCTAssertTrue(cancellation.cancel(runId: nil))
        XCTAssertTrue(cancellation.isCancelled)
        cancellation.end()
        XCTAssertFalse(cancellation.cancel(runId: nil))
        cancellation.begin(runId: "b")
        XCTAssertFalse(cancellation.isCancelled)
        cancellation.end()
    }

    func testSettleStopsOnTwoEqualReadsOrAtTheCap() {
        var clock = 0.0
        var reads = [1, 2, 3, 3, 9]
        let settled = BatchSettle.run(
            quietMilliseconds: 80,
            maxMilliseconds: 600,
            nowMilliseconds: { clock },
            read: { reads.removeFirst() },
            same: { $0 == $1 },
            pause: { clock += Double($0); return true }
        )
        XCTAssertEqual(settled?.state, 3)
        XCTAssertEqual(settled?.settled, true)
        XCTAssertEqual(settled?.reads, 4)

        clock = 0
        var changing = 0
        let capped = BatchSettle.run(
            quietMilliseconds: 80,
            maxMilliseconds: 200,
            nowMilliseconds: { clock },
            read: { changing += 1; return changing },
            same: { $0 == $1 },
            pause: { clock += Double($0); return true }
        )
        XCTAssertEqual(capped?.settled, false)
        XCTAssertEqual(capped?.reads, 4)

        let stopped = BatchSettle.run(
            quietMilliseconds: 80,
            maxMilliseconds: 600,
            nowMilliseconds: { 0 },
            read: { 1 },
            same: { $0 == $1 },
            pause: { _ in false }
        )
        XCTAssertNil(stopped)
    }
}
