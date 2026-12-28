// swift-tools-version: 6.2
import PackageDescription

let package = Package(
	name: "omp-rpc",
	platforms: [.iOS(.v18), .macOS(.v15)],
	products: [.library(name: "OmpRpc", targets: ["OmpRpc"])],
	targets: [
		.target(name: "OmpRpc"),
		.testTarget(name: "OmpRpcTests", dependencies: ["OmpRpc"], resources: [.copy("Fixtures")]),
	]
)
