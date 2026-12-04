/**
 * Потоковый ремуксер фрагментированного MP4 (fMP4 от Chrome MediaRecorder)
 * в классический перематываемый FastStart MP4 (ftyp + moov + mdat) без перекодирования.
 *
 * Решает проблему браузерных записей, которые в плеере Windows не перематываются
 * (прыгают в начало из-за нулевой длительности в moov и отсутствия таблиц stbl).
 * Не загружает видео целиком в оперативную память: читает только заголовки moof,
 * а медиаданные копирует потоково кусками по 4 МБ.
 */

const COPY_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_32BIT_OFFSET = 0xdf000000;

/**
 * Конвертирует Blob/File фрагментированного MP4 в классический FastStart MP4,
 * записывая результат в потоковый приёмник (writeFn: async (Uint8Array) => void).
 *
 * @param {Blob} sourceBlob Исходный fMP4 файл на диске (OPFS File или Blob).
 * @param {(chunk: Uint8Array) => Promise<void>} writeChunk Функция потоковой записи.
 * @returns {Promise<{remuxed: boolean, totalBytes: number}>}
 */
export async function remuxFmp4ToFastStart(sourceBlob, writeChunk) {
  const fileSize = sourceBlob.size;
  if (fileSize < 64) {
    return { remuxed: false, totalBytes: 0 };
  }

  // 1. Сканируем верхнеуровневые боксы (читаем только 16-байтные заголовки, не трогая mdat)
  const topBoxes = [];
  let cursor = 0;
  while (cursor + 8 <= fileSize) {
    const hdrBuf = new Uint8Array(await sourceBlob.slice(cursor, Math.min(fileSize, cursor + 16)).arrayBuffer());
    const dv = new DataView(hdrBuf.buffer, hdrBuf.byteOffset, hdrBuf.byteLength);
    let boxSize = dv.getUint32(0, false);
    const type = ascii(hdrBuf, 4, 8);
    let headerLen = 8;
    if (boxSize === 1) {
      if (hdrBuf.byteLength < 16) break;
      boxSize = Number(dv.getBigUint64(8, false));
      headerLen = 16;
    } else if (boxSize === 0) {
      boxSize = fileSize - cursor;
    }
    if (boxSize < headerLen || cursor + boxSize > fileSize) break;
    topBoxes.push({ type, offset: cursor, size: boxSize, headerLen, bodyOffset: cursor + headerLen });
    cursor += boxSize;
  }

  const ftypMeta = topBoxes.find((b) => b.type === 'ftyp');
  const moovMeta = topBoxes.find((b) => b.type === 'moov');
  const moofMetas = topBoxes.filter((b) => b.type === 'moof');

  // Если это не фрагментированный MP4 (нет moof), ремукс не требуется
  if (!ftypMeta || !moovMeta || moofMetas.length === 0) {
    return { remuxed: false, totalBytes: 0 };
  }

  const moovBytes = new Uint8Array(
    await sourceBlob.slice(moovMeta.offset, moovMeta.offset + moovMeta.size).arrayBuffer()
  );
  const parsedMoov = parseInitialMoov(moovBytes);
  if (!parsedMoov || parsedMoov.tracks.length === 0) {
    return { remuxed: false, totalBytes: 0 };
  }

  const trackMap = new Map();
  for (const trk of parsedMoov.tracks) {
    trackMap.set(trk.trackId, {
      ...trk,
      samples: [],
      chunks: [], // { srcOffset, byteLength, sampleCount }
      totalDuration: 0,
      hasCts: false,
      hasNegativeCts: false
    });
  }

  // 2. Читаем все маленькие боксы moof и собираем карту семплов и чанков в исходном файле
  for (const moofInfo of moofMetas) {
    const moofBuf = new Uint8Array(
      await sourceBlob.slice(moofInfo.offset, moofInfo.offset + moofInfo.size).arrayBuffer()
    );
    parseMoofSamples(moofBuf, moofInfo.offset, trackMap, parsedMoov.trexDefaults);
  }

  // Нормализуем длительности семплов по точным меткам tfdt (Chrome ставит 0 у последнего кадра фрагмента)
  for (const trk of trackMap.values()) {
    finalizeTrackDurations(trk);
  }

  // Проверяем, что хотя бы в одном треке собрались семплы
  let totalPayloadBytes = 0;
  const copySegments = []; // [{ srcOffset, byteLength }]
  for (const trk of trackMap.values()) {
    for (const ch of trk.chunks) {
      ch.destRelOffset = 0; // заполним в порядке укладки в mdat
    }
  }

  // Укладываем чанки в mdat в порядке их следования в исходном файле (сохраняет интерливинг аудио/видео!)
  const allChunks = [];
  for (const trk of trackMap.values()) {
    for (const ch of trk.chunks) {
      allChunks.push(ch);
    }
  }
  if (allChunks.length === 0) {
    return { remuxed: false, totalBytes: 0 };
  }
  allChunks.sort((a, b) => a.srcOffset - b.srcOffset);

  for (const ch of allChunks) {
    if (ch.srcOffset < 0 || ch.srcOffset + ch.byteLength > fileSize) {
      return { remuxed: false, totalBytes: 0 };
    }
    ch.destRelOffset = totalPayloadBytes;
    totalPayloadBytes += ch.byteLength;

    // Склеиваем смежные куски исходного файла для минимального числа операций чтения
    const prev = copySegments[copySegments.length - 1];
    if (prev && prev.srcOffset + prev.byteLength === ch.srcOffset) {
      prev.byteLength += ch.byteLength;
    } else {
      copySegments.push({ srcOffset: ch.srcOffset, byteLength: ch.byteLength });
    }
  }

  // 3. Строим стандартный ftyp и плоский moov с заполненными таблицами stbl
  const ftypBytes = makeBox('ftyp', concatBytes([
    asciiBytes('isom'),
    u32be(0x200),
    asciiBytes('isomiso2avc1mp41')
  ]));

  const use64BitOffsets = totalPayloadBytes + 16 * 1024 * 1024 > MAX_32BIT_OFFSET;
  const mdatHeaderLen = totalPayloadBytes + 8 > 0xffffffff ? 16 : 8;

  // Первый проход сборки moov с нулевым базовым смещением, чтобы узнать точный размер moov
  const dummyMoov = buildFlatMoov(parsedMoov, trackMap, 0, use64BitOffsets);
  const mdatDataStart = ftypBytes.byteLength + dummyMoov.byteLength + mdatHeaderLen;
  const finalMoov = buildFlatMoov(parsedMoov, trackMap, mdatDataStart, use64BitOffsets);

  const mdatHeader = mdatHeaderLen === 16
    ? concatBytes([u32be(1), asciiBytes('mdat'), u64be(BigInt(totalPayloadBytes + 16))])
    : concatBytes([u32be(totalPayloadBytes + 8), asciiBytes('mdat')]);

  // 4. Потоково записываем ftyp + moov + заголовок mdat + все медиаданные кусками по 4 МБ
  await writeChunk(ftypBytes);
  await writeChunk(finalMoov);
  await writeChunk(mdatHeader);

  for (const seg of copySegments) {
    let pos = 0;
    while (pos < seg.byteLength) {
      const len = Math.min(COPY_CHUNK_BYTES, seg.byteLength - pos);
      const data = new Uint8Array(
        await sourceBlob.slice(seg.srcOffset + pos, seg.srcOffset + pos + len).arrayBuffer()
      );
      await writeChunk(data);
      pos += len;
    }
  }

  return {
    remuxed: true,
    totalBytes: ftypBytes.byteLength + finalMoov.byteLength + mdatHeader.byteLength + totalPayloadBytes
  };
}

function parseInitialMoov(moovBuf) {
  const kids = readChildBoxes(moovBuf, 8, moovBuf.byteLength);
  const mvhdBox = kids.find((b) => b.type === 'mvhd');
  if (!mvhdBox) return null;

  const mvhdBody = moovBuf.subarray(mvhdBox.body, mvhdBox.end);
  const mvhdDv = new DataView(mvhdBody.buffer, mvhdBody.byteOffset, mvhdBody.byteLength);
  const mvhdVer = mvhdBody[0];
  const movieTimescale = mvhdVer === 1 ? mvhdDv.getUint32(20, false) : mvhdDv.getUint32(12, false);

  const trexDefaults = new Map();
  const mvexBox = kids.find((b) => b.type === 'mvex');
  if (mvexBox) {
    for (const tb of readChildBoxes(moovBuf, mvexBox.body, mvexBox.end)) {
      if (tb.type !== 'trex') continue;
      const dv = new DataView(moovBuf.buffer, moovBuf.byteOffset + tb.body, tb.end - tb.body);
      const tid = dv.getUint32(4, false);
      trexDefaults.set(tid, {
        duration: dv.getUint32(12, false),
        size: dv.getUint32(16, false),
        flags: dv.getUint32(20, false)
      });
    }
  }

  const tracks = [];
  for (const trkBox of kids.filter((b) => b.type === 'trak')) {
    const trkKids = readChildBoxes(moovBuf, trkBox.body, trkBox.end);
    const tkhdBox = trkKids.find((b) => b.type === 'tkhd');
    const mdiaBox = trkKids.find((b) => b.type === 'mdia');
    if (!tkhdBox || !mdiaBox) continue;

    const tkhdBody = moovBuf.slice(tkhdBox.body, tkhdBox.end);
    const tkhdDv = new DataView(tkhdBody.buffer, tkhdBody.byteOffset, tkhdBody.byteLength);
    const tkhdVer = tkhdBody[0];
    const trackId = tkhdVer === 1 ? tkhdDv.getUint32(20, false) : tkhdDv.getUint32(12, false);

    const mdiaKids = readChildBoxes(moovBuf, mdiaBox.body, mdiaBox.end);
    const mdhdBox = mdiaKids.find((b) => b.type === 'mdhd');
    const hdlrBox = mdiaKids.find((b) => b.type === 'hdlr');
    const minfBox = mdiaKids.find((b) => b.type === 'minf');
    if (!mdhdBox || !hdlrBox || !minfBox) continue;

    const mdhdBody = moovBuf.slice(mdhdBox.body, mdhdBox.end);
    const mdhdDv = new DataView(mdhdBody.buffer, mdhdBody.byteOffset, mdhdBody.byteLength);
    const mdhdVer = mdhdBody[0];
    const mediaTimescale = mdhdVer === 1 ? mdhdDv.getUint32(20, false) : mdhdDv.getUint32(12, false);
    const handlerType = ascii(moovBuf, hdlrBox.body + 8, hdlrBox.body + 12);
    const hdlrRaw = moovBuf.slice(hdlrBox.offset, hdlrBox.end);

    const minfKids = readChildBoxes(moovBuf, minfBox.body, minfBox.end);
    const stblBox = minfKids.find((b) => b.type === 'stbl');
    if (!stblBox) continue;
    const otherMinfRaw = minfKids
      .filter((b) => b.type !== 'stbl')
      .map((b) => moovBuf.slice(b.offset, b.end));

    const stblKids = readChildBoxes(moovBuf, stblBox.body, stblBox.end);
    const stsdBox = stblKids.find((b) => b.type === 'stsd');
    if (!stsdBox) continue;
    const stsdRaw = moovBuf.slice(stsdBox.offset, stsdBox.end);

    tracks.push({
      trackId,
      handlerType,
      mediaTimescale,
      tkhdBody,
      mdhdBody,
      hdlrRaw,
      otherMinfRaw,
      stsdRaw
    });
  }

  return {
    mvhdBody: moovBuf.slice(mvhdBox.body, mvhdBox.end),
    movieTimescale: movieTimescale || 1000,
    trexDefaults,
    tracks
  };
}

function parseMoofSamples(moofBuf, moofFileOffset, trackMap, trexDefaults) {
  const kids = readChildBoxes(moofBuf, 8, moofBuf.byteLength);
  for (const traf of kids.filter((b) => b.type === 'traf')) {
    const trafKids = readChildBoxes(moofBuf, traf.body, traf.end);
    const tfhd = trafKids.find((b) => b.type === 'tfhd');
    if (!tfhd) continue;

    const tfDv = new DataView(moofBuf.buffer, moofBuf.byteOffset + tfhd.body, tfhd.end - tfhd.body);
    const tfFlags = tfDv.getUint32(0, false) & 0xffffff;
    const trackId = tfDv.getUint32(4, false);
    const track = trackMap.get(trackId);
    if (!track) continue;

    // Читаем точное время начала фрагмента из tfdt (чтобы не терять паузы на статичных слайдах!)
    let fragmentDecodeTime = null;
    const tfdt = trafKids.find((b) => b.type === 'tfdt');
    if (tfdt) {
      const dtDv = new DataView(moofBuf.buffer, moofBuf.byteOffset + tfdt.body, tfdt.end - tfdt.body);
      const dtVer = moofBuf[tfdt.body];
      fragmentDecodeTime = dtVer === 1
        ? Number(dtDv.getBigUint64(4, false))
        : dtDv.getUint32(4, false);
    }

    const trex = trexDefaults.get(trackId) || { duration: 0, size: 0, flags: 0 };
    let pos = 8;
    let baseDataOffset = moofFileOffset;
    if (tfFlags & 0x000001) {
      baseDataOffset = Number(tfDv.getBigUint64(pos, false));
      pos += 8;
    }
    if (tfFlags & 0x000002) pos += 4; // sample_description_index
    const defDuration = tfFlags & 0x000008 ? (pos += 4, tfDv.getUint32(pos - 4, false)) : trex.duration;
    const defSize = tfFlags & 0x000010 ? (pos += 4, tfDv.getUint32(pos - 4, false)) : trex.size;
    const defFlags = tfFlags & 0x000020 ? (pos += 4, tfDv.getUint32(pos - 4, false)) : trex.flags;

    let runningOffset = baseDataOffset;
    for (const trun of trafKids.filter((b) => b.type === 'trun')) {
      const trDv = new DataView(moofBuf.buffer, moofBuf.byteOffset + trun.body, trun.end - trun.body);
      const trVer = moofBuf[trun.body];
      const trFlags = trDv.getUint32(0, false) & 0xffffff;
      const sampleCount = trDv.getUint32(4, false);
      if (sampleCount === 0) continue;

      let rpos = 8;
      let chunkStartOffset = runningOffset;
      if (trFlags & 0x000001) {
        const dataOffset = trDv.getInt32(rpos, false);
        chunkStartOffset = baseDataOffset + dataOffset;
        rpos += 4;
      }
      let firstSampleFlags = defFlags;
      if (trFlags & 0x000004) {
        firstSampleFlags = trDv.getUint32(rpos, false);
        rpos += 4;
      }

      let chunkByteLength = 0;
      let sampleDtsCursor = fragmentDecodeTime;
      for (let i = 0; i < sampleCount; i++) {
        const duration = trFlags & 0x000100 ? (rpos += 4, trDv.getUint32(rpos - 4, false)) : defDuration;
        const size = trFlags & 0x000200 ? (rpos += 4, trDv.getUint32(rpos - 4, false)) : defSize;
        let flags = i === 0 && (trFlags & 0x000004) ? firstSampleFlags : defFlags;
        if (trFlags & 0x000400) {
          flags = trDv.getUint32(rpos, false);
          rpos += 4;
        }
        let cts = 0;
        if (trFlags & 0x000800) {
          cts = trVer === 0 ? trDv.getUint32(rpos, false) : trDv.getInt32(rpos, false);
          rpos += 4;
          if (cts !== 0) track.hasCts = true;
          if (cts < 0) track.hasNegativeCts = true;
        }

        const isSync = (flags & 0x00010000) === 0;
        track.samples.push({
          dts: sampleDtsCursor,
          duration,
          size,
          isSync,
          cts
        });
        if (sampleDtsCursor !== null) {
          sampleDtsCursor += duration;
        }
        chunkByteLength += size;
      }
      // Если в одном traf несколько trun подряд
      fragmentDecodeTime = sampleDtsCursor;

      runningOffset = chunkStartOffset + chunkByteLength;
      if (chunkByteLength > 0) {
        track.chunks.push({
          srcOffset: chunkStartOffset,
          byteLength: chunkByteLength,
          sampleCount,
          destRelOffset: 0
        });
      }
    }
  }
}

function finalizeTrackDurations(track) {
  const n = track.samples.length;
  if (n === 0) return;

  // Вычисляем точную дельту между соседними семплами по tfdt, убирая нулевые длительности и рассинхрон
  for (let i = 0; i < n - 1; i++) {
    const cur = track.samples[i];
    const next = track.samples[i + 1];
    if (cur.dts !== null && next.dts !== null && next.dts > cur.dts) {
      cur.duration = next.dts - cur.dts;
    } else if (!cur.duration || cur.duration <= 0) {
      cur.duration = 1;
    }
  }
  const last = track.samples[n - 1];
  if (!last.duration || last.duration <= 0) {
    last.duration = n > 1 ? track.samples[n - 2].duration : 1000;
  }

  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += track.samples[i].duration;
  }
  track.totalDuration = sum;
}

function buildFlatMoov(parsedMoov, trackMap, mdatDataStart, use64BitOffsets) {
  let maxMovieDuration = 0;
  const trakBoxes = [];

  for (const trk of trackMap.values()) {
    if (trk.samples.length === 0) continue;

    const movieScaledDuration = Math.round(
      (trk.totalDuration / (trk.mediaTimescale || 1)) * parsedMoov.movieTimescale
    );
    if (movieScaledDuration > maxMovieDuration) {
      maxMovieDuration = movieScaledDuration;
    }

    // Обновляем длительность в tkhd (и ставим флаг enabled | in_movie = 0x03)
    const tkhd = trk.tkhdBody.slice();
    tkhd[3] = tkhd[3] | 0x03;
    const tkhdDv = new DataView(tkhd.buffer, tkhd.byteOffset, tkhd.byteLength);
    if (tkhd[0] === 1) {
      tkhdDv.setBigUint64(28, BigInt(movieScaledDuration), false);
    } else {
      tkhdDv.setUint32(20, movieScaledDuration, false);
    }

    // Обновляем длительность в mdhd
    const mdhd = trk.mdhdBody.slice();
    const mdhdDv = new DataView(mdhd.buffer, mdhd.byteOffset, mdhd.byteLength);
    if (mdhd[0] === 1) {
      mdhdDv.setBigUint64(24, BigInt(trk.totalDuration), false);
    } else {
      mdhdDv.setUint32(16, trk.totalDuration, false);
    }

    const stblChildren = [
      trk.stsdRaw,
      buildStts(trk.samples),
      ...(trk.hasCts ? [buildCtts(trk.samples, trk.hasNegativeCts)] : []),
      ...(trk.handlerType === 'vide' ? [buildStss(trk.samples)] : []),
      buildStsc(trk.chunks),
      buildStsz(trk.samples),
      buildChunkOffsets(trk.chunks, mdatDataStart, use64BitOffsets)
    ];

    const stblBox = makeBox('stbl', concatBytes(stblChildren));
    const minfBox = makeBox('minf', concatBytes([...trk.otherMinfRaw, stblBox]));
    const mdiaBox = makeBox('mdia', concatBytes([makeBox('mdhd', mdhd), trk.hdlrRaw, minfBox]));
    trakBoxes.push(makeBox('trak', concatBytes([makeBox('tkhd', tkhd), mdiaBox])));
  }

  const mvhd = parsedMoov.mvhdBody.slice();
  const mvhdDv = new DataView(mvhd.buffer, mvhd.byteOffset, mvhd.byteLength);
  if (mvhd[0] === 1) {
    mvhdDv.setBigUint64(24, BigInt(maxMovieDuration), false);
  } else {
    mvhdDv.setUint32(16, maxMovieDuration, false);
  }

  return makeBox('moov', concatBytes([makeBox('mvhd', mvhd), ...trakBoxes]));
}

function buildStts(samples) {
  const runs = [];
  for (const s of samples) {
    const last = runs[runs.length - 1];
    if (last && last.delta === s.duration) last.count++;
    else runs.push({ count: 1, delta: s.duration });
  }
  const body = new Uint8Array(8 + runs.length * 8);
  const dv = new DataView(body.buffer);
  dv.setUint32(4, runs.length, false);
  let off = 8;
  for (const r of runs) {
    dv.setUint32(off, r.count, false);
    dv.setUint32(off + 4, r.delta, false);
    off += 8;
  }
  return makeBox('stts', body);
}

function buildCtts(samples, useSigned) {
  const runs = [];
  for (const s of samples) {
    const last = runs[runs.length - 1];
    if (last && last.offset === s.cts) last.count++;
    else runs.push({ count: 1, offset: s.cts });
  }
  const body = new Uint8Array(8 + runs.length * 8);
  body[0] = useSigned ? 1 : 0;
  const dv = new DataView(body.buffer);
  dv.setUint32(4, runs.length, false);
  let off = 8;
  for (const r of runs) {
    dv.setUint32(off, r.count, false);
    if (useSigned) dv.setInt32(off + 4, r.offset, false);
    else dv.setUint32(off + 4, r.offset, false);
    off += 8;
  }
  return makeBox('ctts', body);
}

function buildStss(samples) {
  const syncIndices = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].isSync) syncIndices.push(i + 1);
  }
  if (syncIndices.length === 0 && samples.length > 0) syncIndices.push(1);
  const body = new Uint8Array(8 + syncIndices.length * 4);
  const dv = new DataView(body.buffer);
  dv.setUint32(4, syncIndices.length, false);
  let off = 8;
  for (const idx of syncIndices) {
    dv.setUint32(off, idx, false);
    off += 4;
  }
  return makeBox('stss', body);
}

function buildStsc(chunks) {
  const entries = [];
  for (let i = 0; i < chunks.length; i++) {
    const spc = chunks[i].sampleCount;
    const prev = entries[entries.length - 1];
    if (!prev || prev.samplesPerChunk !== spc) {
      entries.push({ firstChunk: i + 1, samplesPerChunk: spc, sampleDescIndex: 1 });
    }
  }
  const body = new Uint8Array(8 + entries.length * 12);
  const dv = new DataView(body.buffer);
  dv.setUint32(4, entries.length, false);
  let off = 8;
  for (const e of entries) {
    dv.setUint32(off, e.firstChunk, false);
    dv.setUint32(off + 4, e.samplesPerChunk, false);
    dv.setUint32(off + 8, e.sampleDescIndex, false);
    off += 12;
  }
  return makeBox('stsc', body);
}

function buildStsz(samples) {
  const body = new Uint8Array(12 + samples.length * 4);
  const dv = new DataView(body.buffer);
  dv.setUint32(4, 0, false);
  dv.setUint32(8, samples.length, false);
  let off = 12;
  for (const s of samples) {
    dv.setUint32(off, s.size, false);
    off += 4;
  }
  return makeBox('stsz', body);
}

function buildChunkOffsets(chunks, mdatDataStart, use64Bit) {
  if (use64Bit) {
    const body = new Uint8Array(8 + chunks.length * 8);
    const dv = new DataView(body.buffer);
    dv.setUint32(4, chunks.length, false);
    let off = 8;
    for (const c of chunks) {
      dv.setBigUint64(off, BigInt(mdatDataStart + c.destRelOffset), false);
      off += 8;
    }
    return makeBox('co64', body);
  }
  const body = new Uint8Array(8 + chunks.length * 4);
  const dv = new DataView(body.buffer);
  dv.setUint32(4, chunks.length, false);
  let off = 8;
  for (const c of chunks) {
    dv.setUint32(off, mdatDataStart + c.destRelOffset, false);
    off += 4;
  }
  return makeBox('stco', body);
}

function readChildBoxes(buf, start, end) {
  const out = [];
  let off = start;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (off + 8 <= end) {
    let sz = dv.getUint32(off, false);
    const type = ascii(buf, off + 4, off + 8);
    let hdr = 8;
    if (sz === 1) {
      if (off + 16 > end) break;
      sz = Number(dv.getBigUint64(off + 8, false));
      hdr = 16;
    } else if (sz === 0) {
      sz = end - off;
    }
    if (sz < hdr || off + sz > end) break;
    out.push({ type, offset: off, body: off + hdr, end: off + sz, size: sz });
    off += sz;
  }
  return out;
}

function makeBox(type, body) {
  const out = new Uint8Array(8 + body.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function u32be(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, false);
  return b;
}

function u64be(big) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, big, false);
  return b;
}

function ascii(buf, start, end) {
  let s = '';
  for (let i = start; i < end; i++) s += String.fromCharCode(buf[i]);
  return s;
}

function asciiBytes(str) {
  const b = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) b[i] = str.charCodeAt(i);
  return b;
}

function concatBytes(arrays) {
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const a of arrays) {
    out.set(a, pos);
    pos += a.byteLength;
  }
  return out;
}
