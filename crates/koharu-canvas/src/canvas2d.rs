//! Canvas 2D consumes the same validated manifests, resources and shaped glyphs as WebGPU.
use koharu_rasterizer::{
    PreparedFrameManifest, PreparedGlyphRun, PreparedResource, PreparedResourcePacket,
};
use skrifa::{
    FontRef, GlyphId, MetadataProvider,
    instance::{NormalizedCoord, Size},
    outline::{DrawSettings, OutlinePen},
};
use vello::kurbo::{Affine, BezPath, Diagonal2, Join, expand_path};
use wasm_bindgen::prelude::*;

fn error(e: impl std::fmt::Display) -> JsValue {
    js_sys::Error::new(&e.to_string()).into()
}

#[wasm_bindgen(js_name = decodeCanvasManifest)]
pub fn decode_manifest(bytes: &[u8]) -> Result<JsValue, JsValue> {
    let manifest = PreparedFrameManifest::decode(bytes).map_err(error)?;
    serde_wasm_bindgen::to_value(&manifest).map_err(error)
}

#[wasm_bindgen]
pub struct CanvasResource(PreparedResourcePacket);

#[wasm_bindgen]
impl CanvasResource {
    #[wasm_bindgen(constructor)]
    pub fn new(id: &str, bytes: &[u8]) -> Result<CanvasResource, JsValue> {
        let packet = PreparedResourcePacket::decode(bytes).map_err(error)?;
        if packet.id().to_string() != id {
            return Err(error("canvas resource ID mismatch"));
        }
        Ok(Self(packet))
    }

    #[wasm_bindgen(getter, js_name = mediaType)]
    pub fn media_type(&self) -> Option<String> {
        match self.0.resource() {
            PreparedResource::EncodedRaster { media_type, .. } => Some(media_type.clone()),
            PreparedResource::Font { .. } => None,
        }
    }

    #[wasm_bindgen(js_name = rasterBytes)]
    pub fn raster_bytes(&self) -> Result<js_sys::Uint8Array, JsValue> {
        let PreparedResource::EncodedRaster { bytes, .. } = self.0.resource() else {
            return Err(error("expected an encoded raster"));
        };
        Ok(js_sys::Uint8Array::from(bytes.as_ref()))
    }

    #[wasm_bindgen(js_name = glyphPath)]
    pub fn glyph_path(&self, run: JsValue) -> Result<String, JsValue> {
        let PreparedResource::Font { bytes, .. } = self.0.resource() else {
            return Err(error("expected a font"));
        };
        let run: PreparedGlyphRun = serde_wasm_bindgen::from_value(run).map_err(error)?;
        let font = FontRef::from_index(bytes, run.font_index).map_err(error)?;
        let outlines = font.outline_glyphs();
        let coords: Vec<_> = run
            .normalized_coords
            .into_iter()
            .map(NormalizedCoord::from_bits)
            .collect();
        let mut combined = BezPath::new();
        let local = Affine::scale_non_uniform(1.0, -1.0)
            * run
                .glyph_transform
                .map(Affine::new)
                .unwrap_or(Affine::IDENTITY);
        for glyph in run.glyphs {
            let Some(outline) = outlines.get(GlyphId::new(glyph.id)) else {
                continue;
            };
            let mut path = BezPath::new();
            outline
                .draw(
                    DrawSettings::unhinted(Size::new(run.font_size), coords.as_slice()),
                    &mut Pen(&mut path),
                )
                .map_err(error)?;
            if run.embolden != [0.0, 0.0] {
                path = expand_path(
                    &path,
                    Diagonal2::new(run.embolden[0].into(), run.embolden[1].into()),
                    Join::Round,
                    4.0,
                    0.1,
                );
            }
            let placement = Affine::translate((f64::from(glyph.x), f64::from(glyph.y))) * local;
            path.apply_affine(placement);
            combined.extend(path);
        }
        Ok(combined.to_svg())
    }
}

struct Pen<'a>(&'a mut BezPath);

impl OutlinePen for Pen<'_> {
    fn move_to(&mut self, x: f32, y: f32) {
        self.0.move_to((f64::from(x), f64::from(y)));
    }
    fn line_to(&mut self, x: f32, y: f32) {
        self.0.line_to((f64::from(x), f64::from(y)));
    }
    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        self.0
            .quad_to((f64::from(x1), f64::from(y1)), (f64::from(x), f64::from(y)));
    }
    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        self.0.curve_to(
            (f64::from(x1), f64::from(y1)),
            (f64::from(x2), f64::from(y2)),
            (f64::from(x), f64::from(y)),
        );
    }
    fn close(&mut self) {
        self.0.close_path();
    }
}
