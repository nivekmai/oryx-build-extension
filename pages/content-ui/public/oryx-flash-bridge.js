(() => {
  if (window.__oryxCustomFirmwareBridgeInstalled) return;
  window.__oryxCustomFirmwareBridgeInstalled = true;

  const ARM_TIMEOUT_MS = 180_000;
  const DFU_SUFFIX_LENGTH = 16;
  let pendingFirmware = null;
  let expiryTimer = 0;
  const originalFetch = window.fetch.bind(window);

  const computeDfuCrc32 = (bytes, length) => {
    let crc = 0xffffffff;
    for (let index = 0; index < length; index++) {
      crc ^= bytes[index];
      for (let bit = 0; bit < 8; bit++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return crc >>> 0;
  };

  const hasDfuSuffix = bytes => {
    if (bytes.length < DFU_SUFFIX_LENGTH) return false;
    const suffix = bytes.subarray(bytes.length - DFU_SUFFIX_LENGTH);
    return suffix[8] === 0x55 && suffix[9] === 0x46 && suffix[10] === 0x44 && suffix[11] === DFU_SUFFIX_LENGTH;
  };

  const isDfuSeContainer = bytes =>
    bytes.length >= 5 &&
    bytes[0] === 0x44 &&
    bytes[1] === 0x66 &&
    bytes[2] === 0x75 &&
    bytes[3] === 0x53 &&
    bytes[4] === 0x65;

  const clearPendingFirmware = () => {
    pendingFirmware = null;
    window.clearTimeout(expiryTimer);
    expiryTimer = 0;
  };

  const attachOryxSuffix = (firmware, referenceFirmware) => {
    const reference = new Uint8Array(referenceFirmware);
    if (isDfuSeContainer(reference) || !hasDfuSuffix(reference)) {
      throw new Error('Oryx firmware did not include a supported DFU suffix for this keyboard.');
    }

    const custom = new Uint8Array(firmware);
    if (isDfuSeContainer(custom)) {
      throw new Error('The custom firmware container format is not supported by Oryx.');
    }

    const refSuffix = reference.subarray(reference.length - DFU_SUFFIX_LENGTH);
    let payload = custom;

    if (hasDfuSuffix(custom)) {
      const customSuffix = custom.subarray(custom.length - DFU_SUFFIX_LENGTH);
      const customView = new DataView(customSuffix.buffer, customSuffix.byteOffset, DFU_SUFFIX_LENGTH);
      const bcdDfu = customView.getUint16(6, true);
      const storedCrc = customView.getUint32(12, true);
      const computedCrc = computeDfuCrc32(custom, custom.length - 4);
      const knownDfuVersion = bcdDfu === 0x0100 || bcdDfu === 0x011a;

      if (storedCrc !== computedCrc) {
        if (knownDfuVersion) {
          throw new Error('The custom firmware artifact has an invalid DFU suffix checksum.');
        }
      } else {
        const refView = new DataView(refSuffix.buffer, refSuffix.byteOffset, DFU_SUFFIX_LENGTH);
        const customPid = customView.getUint16(2, true);
        const customVid = customView.getUint16(4, true);
        const refPid = refView.getUint16(2, true);
        const refVid = refView.getUint16(4, true);
        const vidMatches = customVid === 0xffff || refVid === 0xffff || customVid === refVid;
        const pidMatches = customPid === 0xffff || refPid === 0xffff || customPid === refPid;
        if (!vidMatches || !pidMatches) {
          throw new Error('The custom firmware DFU target device does not match this Oryx keyboard.');
        }
        payload = custom.subarray(0, custom.length - DFU_SUFFIX_LENGTH);
      }
    }

    if (payload.byteLength === 0) {
      throw new Error('The custom firmware image is empty.');
    }

    const image = new Uint8Array(payload.byteLength + DFU_SUFFIX_LENGTH);
    image.set(payload);
    image.set(refSuffix.subarray(0, 12), payload.byteLength);

    // USB DFU 1.1 Section B.1: dwCRC is the un-inverted CRC-32 accumulator (no final XOR 0xFFFFFFFF).
    const crc = computeDfuCrc32(image, image.length - 4);
    new DataView(image.buffer).setUint32(image.length - 4, crc, true);
    return image.buffer;
  };

  window.fetch = (input, init) => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : (input?.url ?? '');
    if (pendingFirmware && /^https:\/\/oryx\.zsa\.io\/firmware\//.test(url)) {
      const firmware = pendingFirmware;
      clearPendingFirmware();
      return originalFetch(input, init).then(async response => {
        try {
          if (!response.ok) throw new Error(`Oryx firmware request failed (${response.status}).`);
          const image = attachOryxSuffix(firmware, await response.clone().arrayBuffer());
          document.dispatchEvent(new CustomEvent('oryx-custom-firmware-used'));
          return new Response(image, {
            status: response.status,
            statusText: response.statusText,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(image.byteLength),
            },
          });
        } catch (error) {
          document.dispatchEvent(
            new CustomEvent('oryx-custom-firmware-error', {
              detail: error instanceof Error ? error.message : String(error),
            }),
          );
          throw error;
        }
      });
    }
    return originalFetch(input, init);
  };

  document.addEventListener('oryx-custom-firmware-arm', event => {
    try {
      if (typeof event.detail !== 'string' || event.detail.length > 700_000) return;
      const binary = atob(event.detail);
      if (binary.length === 0 || binary.length > 512 * 1024) return;
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);

      clearPendingFirmware();
      pendingFirmware = bytes.buffer;
      expiryTimer = window.setTimeout(() => {
        clearPendingFirmware();
        document.dispatchEvent(new CustomEvent('oryx-custom-firmware-expired'));
      }, ARM_TIMEOUT_MS);
    } catch (error) {
      clearPendingFirmware();
      document.dispatchEvent(
        new CustomEvent('oryx-custom-firmware-error', {
          detail: error instanceof Error ? error.message : 'Failed to prepare custom firmware.',
        }),
      );
    }
  });

  document.addEventListener('oryx-custom-firmware-disarm', () => {
    clearPendingFirmware();
  });

  document.documentElement.dataset.oryxCustomFirmwareBridge = 'ready';
})();
