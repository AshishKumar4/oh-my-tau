import OmoiCore
import Testing

/// A formula crosses as the core reads and lays it out: its TeX as written, backslashes and all, and a drawing in em
/// whose glyphs have outlines; what only looks like one stays text, and what cannot be laid out has no drawing.
@Test func formulasCrossAsWritten() {
	let runs = inlineRuns(text: #"For $k \ge 2$, a run costs $5 and $10"#)
	#expect(runs.map(\.text) == ["For ", #"$k \ge 2$"#, ", a run costs $5 and $10"])
	#expect(runs[1].tex == #"k \ge 2"# && !runs[1].isDisplay && runs[0].tex == nil)

	let gate = #"$$\gamma_k = \sigma\!\left(x\right), \qquad z = \gamma_k\,\Delta$$"#
	let blocks = textBlocks(text: "The gate\n\(gate)\nmixes it in.")
	#expect(blocks == [.paragraph(text: "The gate"), .math(tex: String(gate.dropFirst(2).dropLast(2)), source: gate), .paragraph(text: "mixes it in.")])

	guard let drawing = mathDrawing(tex: #"k \ge 2"#, display: false) else {
		Issue.record("no drawing")
		return
	}
	let glyphs = drawing.marks.compactMap { mark -> (face: UInt8, code: UInt32)? in
		if case .glyph(let face, let code, _, _, _, _) = mark { (face, code) } else { nil }
	}
	#expect(String(String.UnicodeScalarView(glyphs.compactMap { Unicode.Scalar($0.code) })) == "k≥2")
	#expect(glyphs.allSatisfy { !mathOutline(face: $0.face, code: $0.code).isEmpty })
	#expect(drawing.width > 2 && drawing.height > 0.5 && drawing.depth > 0)
	#expect(mathDrawing(tex: #"\undefinedmacro{x}"#, display: false) == nil)
}
