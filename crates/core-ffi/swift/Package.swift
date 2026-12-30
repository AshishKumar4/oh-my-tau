// swift-tools-version: 6.2
// The core of the omoi apps for the iPhone and the Mac: its static library in an XCFramework, and the Swift UniFFI made
// to call it. `../apple.sh` builds both into a folder with this package, and `../linux.sh` the same for Linux, with the
// library as a system library; it does not build where it lies.
import PackageDescription

#if os(Linux)
let library: Target = .systemLibrary(name: "omoi_core_ffiFFI")
#else
let library: Target = .binaryTarget(name: "omoi_core_ffiFFI", path: "omoi_core_ffiFFI.xcframework")
#endif

let package = Package(
	name: "OmoiCore",
	platforms: [.iOS(.v18), .macOS(.v15)],
	products: [.library(name: "OmoiCore", targets: ["OmoiCore"])],
	targets: [
		library,
		.target(name: "OmoiCore", dependencies: ["omoi_core_ffiFFI"]),
		.testTarget(name: "OmoiCoreTests", dependencies: ["OmoiCore"]),
	]
)
