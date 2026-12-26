/**
 * Screenshot Module for Page Image Saver Extension
 * Adds the ability to capture and save screenshots
 */
(function() {
  'use strict';
  
  // Create screenshot namespace to avoid conflicts
  window.PageScreenshot = {
    // Capture visible part of the page using Chrome API, with retry on quota error
    captureVisiblePart: function(captureUrl = window.location.href) {
      const attempt = (retriesLeft) => new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ action: 'captureVisibleTab', captureUrl }, response => {
          const err = chrome.runtime.lastError;
          if (err || (response && response.error)) {
            const errMsg = err ? err.message : response.error;
            if (retriesLeft > 0 && errMsg && errMsg.includes('quota')) {
              setTimeout(() => attempt(retriesLeft - 1).then(resolve, reject), 600);
            } else {
              reject(new Error(errMsg || 'captureVisibleTab failed'));
            }
            return;
          }
          if (response && response.dataUrl) {
            resolve(response.dataUrl);
          } else {
            reject(new Error(response?.error || 'Failed to capture screenshot'));
          }
        });
      });
      return attempt(3);
    },

    // Capture the full page using scroll-and-stitch
    captureFullPage: async function(onPart) {
      const captureUrl = window.location.href;
      const container = document.getElementById('image-selector-container');
      if (container) container.style.display = 'none';

      const reportedDpr = window.devicePixelRatio || 1;
      const viewH = window.innerHeight;
      const viewW = window.innerWidth;
      const totalW = document.documentElement.scrollWidth;
      const totalH = document.documentElement.scrollHeight;
      const origScrollX = window.scrollX;
      const origScrollY = window.scrollY;

      // Hide fixed/sticky elements so they don't repeat in every strip.
      // Also watch for late-appearing ones (cookie banners, chat widgets, etc.)
      const hiddenEls = new Set();

      const hideFixedEl = (el) => {
        if (hiddenEls.has(el)) return;
        const pos = getComputedStyle(el).position;
        if (pos === 'fixed' || pos === 'sticky') {
          el.dataset._screenshotHidden = el.style.visibility;
          el.style.visibility = 'hidden';
          hiddenEls.add(el);
        }
      };

      document.querySelectorAll('*').forEach(hideFixedEl);

      const pendingScans = [];
      const scannedNodes = new WeakSet();
      let scanPromise = null;
      let scanCancelled = false;
      const scanAddedNodes = async () => {
        let batchSize = 0;
        while (!scanCancelled && pendingScans.length) {
          const next = pendingScans[0].next();
          if (next.done) {
            pendingScans.shift();
            continue;
          }
          hideFixedEl(next.value);
          if (++batchSize >= 100) {
            batchSize = 0;
            await new Promise(resolve => setTimeout(resolve, 0));
          }
        }
      };
      const scheduleScan = () => {
        if (scanCancelled || scanPromise) return;
        scanPromise = scanAddedNodes().finally(() => {
          scanPromise = null;
          if (!scanCancelled && pendingScans.length) scheduleScan();
        });
      };
      const observer = new MutationObserver(mutations => {
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (node.nodeType === 1) {
              pendingScans.push(globalThis.PageImageSaverHelpers.getElementsForFixedCheck(node, scannedNodes));
            }
          }
          if (m.type === 'attributes' && m.target.nodeType === 1) {
            hideFixedEl(m.target);
          }
        }
        if (pendingScans.length) scheduleScan();
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });

      const loadImage = (dataUrl) => new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Screenshot viewport decoding failed.'));
        img.src = dataUrl;
      });

      try {
        if (totalW > viewW) {
          throw new Error('Full-page screenshot has horizontal overflow; use visible-area capture instead.');
        }
        const {getScreenshotLayout} = globalThis.PageImageSaverHelpers;
        const initial = getScreenshotLayout(totalW, totalH, reportedDpr);
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Screenshot 2D canvas context is unavailable');

        let bitmapWidth;
        let bitmapHeight;
        const readViewport = async y => {
          window.scrollTo(0, y);
          // Wait for repaint and respect Chrome's two captures per second.
          await new Promise(r => setTimeout(r, 500));
          while (scanPromise) await scanPromise;
          const scrollX = window.scrollX;
          const scrollY = window.scrollY;
          const image = await loadImage(await this.captureVisiblePart(captureUrl));
          if (window.innerWidth !== viewW || window.innerHeight !== viewH ||
              (window.devicePixelRatio || 1) !== reportedDpr ||
              window.scrollX !== scrollX || window.scrollY !== scrollY || scrollX !== 0 ||
              (bitmapWidth !== undefined &&
                (image.naturalWidth !== bitmapWidth || image.naturalHeight !== bitmapHeight))) {
            throw new Error('Screenshot viewport changed during capture.');
          }
          bitmapWidth = image.naturalWidth;
          bitmapHeight = image.naturalHeight;
          return image;
        };

        let img = await readViewport(0);
        // Display emulation can change devicePixelRatio without changing the
        // captured bitmap. Only adopt a different scale if both axes agree.
        const dpr = Math.abs(img.naturalWidth - viewW * reportedDpr) > 1
          ? img.naturalWidth / viewW : reportedDpr;
        const layout = dpr === reportedDpr
          ? initial : getScreenshotLayout(totalW, totalH, dpr);
        // Fractional zoom can round CSS width one pixel beyond the bitmap.
        const width = Math.min(layout.width, img.naturalWidth);
        const {height, partHeight} = layout;
        if (img.naturalWidth < layout.width - 1 || Math.abs(img.naturalHeight - viewH * dpr) > 1 ||
            Math.round(window.scrollY * dpr) !== 0) {
          throw new Error('Screenshot viewport does not match the top of the page.');
        }
        const count = Math.ceil(height / partHeight);
        if (count > 1 && typeof onPart !== 'function') {
          throw new Error('Full-page screenshot requires a multipart save handler.');
        }

        // Keep one canvas and one viewport in memory. All row offsets below
        // are physical pixels, including where the last viewport overlaps.
        let row = 0;
        let top = 0;
        for (let index = 1; index <= count; index++) {
          const start = row;
          canvas.width = width;
          canvas.height = Math.min(partHeight, height - start);

          while (row < start + canvas.height) {
            if (row === top + img.naturalHeight) {
              const target = Math.min(row, height - img.naturalHeight);
              img = await readViewport(target / dpr);
              top = Math.round(window.scrollY * dpr);
              // At fractional zoom Chrome can clamp the last scroll one
              // physical pixel short of the independently rounded page height.
              // Align that final viewport to the bottom when it overlaps.
              if (top < row && top + img.naturalHeight === height - 1 &&
                  window.scrollY + window.innerHeight >= totalH) {
                top++;
              }
              if (img.naturalWidth < width || top > row || top + img.naturalHeight <= row) {
                throw new Error('Screenshot viewport changed or could not reach the next row.');
              }
            }
            const rows = Math.min(top + img.naturalHeight, start + canvas.height) - row;
            ctx.drawImage(img, 0, row - top, width, rows, 0, row - start, width, rows);
            row += rows;
          }

          // Keep the same pixel dimensions even for unusually dense photos.
          const maxLength = 48 * 1024 * 1024;
          let dataUrl = canvas.toDataURL('image/jpeg', 0.85);
          for (const quality of [0.7, 0.5]) {
            if (dataUrl.length <= maxLength) break;
            dataUrl = canvas.toDataURL('image/jpeg', quality);
          }
          canvas.width = 0;
          if (!/^data:image\/jpeg;base64,./.test(dataUrl)) {
            throw new Error('Screenshot JPEG encoding failed.');
          }
          if (dataUrl.length > maxLength) {
            throw new Error('Screenshot JPEG exceeds the message size limit.');
          }
          if (count === 1) return dataUrl;
          await onPart(dataUrl, index, count);
        }
      } finally {
        observer.disconnect();
        scanCancelled = true;
        pendingScans.length = 0;
        hiddenEls.forEach(el => {
          el.style.visibility = el.dataset._screenshotHidden;
          delete el.dataset._screenshotHidden;
        });
        window.scrollTo(origScrollX, origScrollY);
        if (container) container.style.display = '';
      }
    },
    
    saveScreenshot: function(screenshot, filename, metadata) {
      return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({action: 'processScreenshot', screenshot, filename, metadata}, response => {
          const error = chrome.runtime.lastError?.message || response?.error;
          if (response?.success && !response.provisional && !error) {
            resolve(response.url);
          } else {
            reject(new Error(error || 'Screenshot save completion was not confirmed.'));
          }
        });
      });
    },

    initiateScreenshot: async function(fullPage = true) {
      const metadata = {
        url: window.location.href,
        title: document.title,
        timestamp: new Date().toISOString(),
        captureType: fullPage ? 'full_page' : 'visible_area'
      };
      const pageTitle = metadata.title.replace(/[^a-z0-9]/gi, '_').substring(0, 50);
      const stamp = metadata.timestamp.replace(/[:.]/g, '-');
      const base = `screenshot_${pageTitle}_${stamp}`;
      let saved = 0;
      let total = 0;
      const savePart = async (dataUrl, index, count) => {
        total = count;
        const number = String(index).padStart(Math.max(3, String(count).length), '0');
        await this.saveScreenshot(dataUrl, `screenshot_${stamp}_part${number}_of_${count}.jpg`, metadata);
        saved++;
      };

      try {
        if (fullPage) this.showSavingNotification('Capturing full page...');
        const image = fullPage ? await this.captureFullPage(savePart) : await this.captureVisiblePart();
        if (total) {
          if (saved !== total) throw new Error('Capture ended early.');
          this.showCompletionNotification(true, null, null, saved);
        } else {
          this.showSavingNotification();
          const url = await this.saveScreenshot(image, base + (fullPage ? '.jpg' : '.png'), metadata);
          this.showCompletionNotification(true, url);
        }
      } catch (error) {
        console.error('Screenshot error:', error);
        const progress = total ? `Saved ${saved} of ${total} parts. ` : '';
        this.showCompletionNotification(false, null, progress + error.message);
      }
    },

    // Show a saving notification
    showSavingNotification: function(customMessage = 'Saving screenshot...') {
      // Remove any existing notification first
      const existingNotification = document.getElementById('screenshot-saving-notification');
      if (existingNotification) {
        document.body.removeChild(existingNotification);
      }

      // Create notification element
      const notification = document.createElement('div');
      notification.id = 'screenshot-saving-notification';
      
      notification.style.cssText = `
        position: fixed;
        bottom: 20px;
        right: 20px;
        background-color: rgba(0, 0, 0, 0.8);
        color: white;
        padding: 15px 20px;
        border-radius: 5px;
        z-index: 999999;
        font-family: Arial, sans-serif;
        display: flex;
        align-items: center;
        box-shadow: 0 4px 8px rgba(0, 0, 0, 0.2);
        transition: opacity 0.3s ease-in-out;
      `;
      
      // Add a spinner
      const spinner = document.createElement('div');
      spinner.style.cssText = `
        width: 20px;
        height: 20px;
        border: 2px solid rgba(255, 255, 255, 0.3);
        border-radius: 50%;
        border-top-color: white;
        animation: spin 1s linear infinite;
        margin-right: 15px;
      `;
      
      // Add a keyframe animation for the spinner if it doesn't exist yet
      if (!document.querySelector('style[data-spinner-animation]')) {
        const styleSheet = document.createElement('style');
        styleSheet.setAttribute('data-spinner-animation', 'true');
        styleSheet.textContent = `
          @keyframes spin {
            to { transform: rotate(360deg); }
          }
        `;
        document.head.appendChild(styleSheet);
      }
      
      // Create message
      const message = document.createElement('div');
      message.textContent = customMessage;
      
      // Add elements to container
      notification.appendChild(spinner);
      notification.appendChild(message);
      
      // Add to body
      document.body.appendChild(notification);
    },
    
    // Show completion notification
    showCompletionNotification: function(success, url, errorMessage, parts) {
      // Remove saving notification if it exists
      const savingNotification = document.getElementById('screenshot-saving-notification');
      if (savingNotification) {
        document.body.removeChild(savingNotification);
      }
      
      // Create notification element
      const notification = document.createElement('div');
      notification.id = 'screenshot-completion-notification';
      
      // Set styles based on success or failure
      const bgColor = success ? '#34A853' : '#EA4335';
      const icon = success ? '✓' : '✗';
      
      notification.style.cssText = `
        position: fixed;
        bottom: 20px;
        right: 20px;
        background-color: ${bgColor};
        color: white;
        padding: 15px 20px;
        border-radius: 5px;
        z-index: 999999;
        font-family: Arial, sans-serif;
        display: flex;
        align-items: center;
        box-shadow: 0 4px 8px rgba(0, 0, 0, 0.2);
        opacity: 0;
        transition: opacity 0.3s ease-in-out;
      `;
      
      // Add icon
      const iconEl = document.createElement('div');
      iconEl.style.cssText = `
        font-size: 20px;
        margin-right: 15px;
        font-weight: bold;
      `;
      iconEl.textContent = icon;
      
      // Add message
      const message = document.createElement('div');
      if (success) {
        message.textContent = parts ? `Saved all ${parts} screenshot parts.` : 'Screenshot saved successfully!';
      } else {
        message.textContent = errorMessage || 'Failed to save screenshot';
      }
      
      // Add elements to container
      notification.appendChild(iconEl);
      notification.appendChild(message);
      
      // Add to body
      document.body.appendChild(notification);
      
      // Show with animation
      setTimeout(() => {
        notification.style.opacity = '1';
      }, 10);
      
      // Remove after a few seconds
      setTimeout(() => {
        notification.style.opacity = '0';
        setTimeout(() => {
          if (notification.parentNode) {
            document.body.removeChild(notification);
          }
        }, 300);
      }, 5000);
    }
  };
  
  console.log('Screenshot module loaded and ready');
})();
