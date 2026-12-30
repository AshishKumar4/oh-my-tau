// swift-tools-version: 6.2
// What crossing to the shared core costs, against what the Swift core of the apps (OmpKit) did before it with the same
// frames. It is built in the folder `apple.sh` makes, beside OmpKit and its wire types: `../../omoi-ios/Core` and
// `../../omp-sync/sdk/swift/omp-rpc`, where the Mac app's own build keeps them too.
import PackageDescription

let package = Package(
	name: "Bench",
	platforms: [.macOS(.v26)],
	dependencies: [
		.package(path: ".."),
		.package(path: "../../omoi-ios/Core"),
		.package(path: "../../omp-sync/sdk/swift/omp-rpc"),
	],
	targets: [
		.executableTarget(
			name: "bench",
			dependencies: [
				.product(name: "OmoiCore", package: "OmoiCore"),
				.product(name: "OmpKit", package: "Core"),
				.product(name: "OmpRpc", package: "omp-rpc"),
			]
		)
	]
)
