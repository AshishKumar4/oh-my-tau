// swift-tools-version: 6.2
// The core of the omoi apps for the iPhone and the Mac: its static library in an XCFramework, and the Swift UniFFI made
// to call it. `../apple.sh` builds both into a folder with this package; it does not build where it lies.
import PackageDescription

let package = Package(
	name: "OmoiCore",
	platforms: [.iOS(.v18), .macOS(.v15)],
	products: [.library(name: "OmoiCore", targets: ["OmoiCore"])],
	targets: [
		.binaryTarget(name: "omoi_core_ffiFFI", path: "omoi_core_ffiFFI.xcframework"),
		// The Swift is made, not written: it keeps the language mode UniFFI writes it for.
		.target(name: "OmoiCore", dependencies: ["omoi_core_ffiFFI"], swiftSettings: [.swiftLanguageMode(.v5)]),
		.testTarget(name: "OmoiCoreTests", dependencies: ["OmoiCore"]),
	]
)
