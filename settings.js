// settings.js - Handles the settings page functionality

document.addEventListener('DOMContentLoaded', () => {
  // Elements
  const storageTypeSelect = document.getElementById('storage-type');
  const s3Config = document.getElementById('s3-config');
  const r2Config = document.getElementById('r2-config');
  const r2AuthMethodRadios = document.getElementsByName('r2AuthMethod');
  const r2ApiKeysFields = document.getElementById('r2-api-keys-fields');
  const r2TokenField = document.getElementById('r2-token-field');
  const settingsForm = document.getElementById('settings-form');
  const testConnectionBtn = document.getElementById('test-connection');
  const goldCapturePresetBtn = document.getElementById('gold-capture-preset');
  const statusMessageDiv = document.getElementById('status-message');
  const saveSettingsBtn = document.getElementById('save-settings');
  let loadedSettings;
  
  // Domain filter elements
  const newDomainInput = document.getElementById('new-domain');
  const newMinWidthInput = document.getElementById('new-min-width');
  const newMinHeightInput = document.getElementById('new-min-height');
  const addDomainFilterBtn = document.getElementById('add-domain-filter');
  const clearDomainFiltersBtn = document.getElementById('clear-domain-filters');
  const domainFiltersTableBody = document.getElementById('domain-filters-body');
  
  // Initial setup - toggle storage config sections
  storageTypeSelect.addEventListener('change', () => {
    const useS3 = storageTypeSelect.value === 's3';
    s3Config.classList.toggle('hidden', !useS3);
    r2Config.classList.toggle('hidden', useS3);
  });
  
  // Toggle R2 auth method fields
  for (const radio of r2AuthMethodRadios) {
    radio.addEventListener('change', () => {
      const useApiKeys = document.getElementById('r2-auth-api-keys').checked;
      r2ApiKeysFields.classList.toggle('hidden', !useApiKeys);
      r2TokenField.classList.toggle('hidden', useApiKeys);
    });
  }
  
  // Load saved settings when page loads
  loadSettings();
  
  // Handle form submission
  settingsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    saveSettings();
  });
  
  // Handle test connection button
  testConnectionBtn.addEventListener('click', () => {
    testConnection();
  });

  goldCapturePresetBtn.addEventListener('click', () => {
    saveSettings(true);
  });
  
  // Handle domain filter actions
  addDomainFilterBtn.addEventListener('click', () => {
    addDomainFilter();
  });
  
  clearDomainFiltersBtn.addEventListener('click', () => {
    clearDomainFilters();
  });

  document.getElementById('clear-ignored-urls').addEventListener('click', () => {
    clearIgnoredUrls();
  });
  
  function setSettingsButtonsDisabled(disabled) {
    for (const button of [saveSettingsBtn, goldCapturePresetBtn, testConnectionBtn]) button.disabled = disabled;
  }

  function settingsRequest(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, response => {
        if (chrome.runtime.lastError || !response) reject(new Error('Could not reach the extension worker.'));
        else if (!response.success) reject(new Error(response.error || 'Settings request failed.'));
        else resolve(response.settings);
      });
    });
  }

  async function loadSettings() {
    setSettingsButtonsDisabled(true);
    try {
      loadedSettings = await settingsRequest({action: 'getUploaderSettings'});
      populateSettingsForm(loadedSettings);
      setSettingsButtonsDisabled(false);
      showMissingCredentials(loadedSettings);
    } catch (error) {
      showStatusMessage(error.message, 'error');
      return;
    }
    chrome.storage.sync.get(['domainSizeFilters', 'ignoredImageUrls'], result => {
      if (storageFailed()) return;
      loadDomainFiltersTable(result.domainSizeFilters || {});
      loadIgnoredUrlsTable(result.ignoredImageUrls || []);
    });
  }

  function showMissingCredentials(settings) {
    const missing = [];
    if (settings.receiver.enabled && !settings.receiver.token) missing.push('receiver token');
    if (settings.s3.bucketName && (!settings.s3.accessKeyId || !settings.s3.secretAccessKey)) {
      missing.push('S3 access keys');
    }
    if (settings.r2.accountId && settings.r2.bucketName) {
      if (settings.r2.useApiToken && !settings.r2.apiToken) missing.push('R2 API token');
      if (!settings.r2.useApiToken && (!settings.r2.accessKeyId || !settings.r2.secretAccessKey)) {
        missing.push('R2 access keys');
      }
    }
    if (missing.length) {
      showStatusMessage(`Credentials are saved per device. Enter the missing ${missing.join(', ')} here, then save.`, 'info');
    }
  }

  function populateSettingsForm(settings) {
    // Set storage type
    storageTypeSelect.value = settings.useS3 ? 's3' : 'r2';
    storageTypeSelect.dispatchEvent(new Event('change'));

    // Set S3 fields
    document.getElementById('s3-region').value = settings.s3.region || '';
    document.getElementById('s3-bucket').value = settings.s3.bucketName || '';
    document.getElementById('s3-folder').value = settings.s3.folderPath || '';
    document.getElementById('s3-access-key').value = settings.s3.accessKeyId || '';
    document.getElementById('s3-secret-key').value = settings.s3.secretAccessKey || '';
    document.getElementById('s3-public').checked = settings.s3.makePublic || false;

    // Set R2 fields
    document.getElementById('r2-account-id').value = settings.r2.accountId || '';
    document.getElementById('r2-bucket').value = settings.r2.bucketName || '';
    document.getElementById('r2-folder').value = settings.r2.folderPath || '';

    // Set R2 auth method
    document.getElementById('r2-auth-token').checked = settings.r2.useApiToken;
    document.getElementById('r2-auth-api-keys').checked = !settings.r2.useApiToken;
    document.getElementById('r2-api-token').value = settings.r2.apiToken;
    document.getElementById('r2-access-key').value = settings.r2.accessKeyId;
    document.getElementById('r2-secret-key').value = settings.r2.secretAccessKey;

    // Trigger auth method radio change event
    for (const radio of r2AuthMethodRadios) {
      if (radio.checked) {
        radio.dispatchEvent(new Event('change'));
        break;
      }
    }

    document.getElementById('r2-public').checked = settings.r2.makePublic || false;

    if (settings.local) {
      document.getElementById('local-enabled').checked = settings.local.enabled || false;
      document.getElementById('local-base-folder').value = settings.local.baseFolder || 'PageImageSaver';
      document.getElementById('local-subfolder').checked = settings.local.subfolderPerDomain || false;
      document.getElementById('local-save-json').checked = settings.local.saveJson || false;
    }
    document.getElementById('receiver-enabled').checked = settings.receiver?.enabled === true;
    document.getElementById('receiver-url').value = settings.receiver?.url || '';
    document.getElementById('receiver-token').value = settings.receiver?.token || '';

    // Set retry settings
    if (settings.retry) {
      document.getElementById('retry-enabled').checked = settings.retry.enabled !== false; // Default to true
      document.getElementById('retry-notifications').checked = settings.retry.showNotification !== false; // Default to true
    }

    // Set general settings
    document.getElementById('preserve-filenames').checked = settings.preserveFilenames;
    document.getElementById('add-metadata').checked = settings.addMetadata;
    document.getElementById('use-domain-folders').checked = settings.useDomainFolders !== false; // Default to true if not set
    document.getElementById('concurrent-uploads').value = settings.maxConcurrentUploads.toString();

    // Set minimum file size (convert bytes to KB)
    const minFileSizeKB = settings.minFileSize / 1024;
    document.getElementById('min-file-size').value = minFileSizeKB;
  }

  // Build settings object from current form values
  function buildSettingsFromForm() {
    const useS3 = storageTypeSelect.value === 's3';
    const useR2ApiToken = document.getElementById('r2-auth-token').checked;
    let minFileSizeKB = parseFloat(document.getElementById('min-file-size').value);
    if (isNaN(minFileSizeKB) || minFileSizeKB < 0) {
      minFileSizeKB = 5;
    }
    return {
      useS3: useS3,
      s3: {
        region: document.getElementById('s3-region').value,
        bucketName: document.getElementById('s3-bucket').value,
        folderPath: document.getElementById('s3-folder').value,
        accessKeyId: document.getElementById('s3-access-key').value,
        secretAccessKey: document.getElementById('s3-secret-key').value,
        makePublic: document.getElementById('s3-public').checked
      },
      r2: {
        accountId: document.getElementById('r2-account-id').value,
        bucketName: document.getElementById('r2-bucket').value,
        folderPath: document.getElementById('r2-folder').value,
        useApiToken: useR2ApiToken,
        accessKeyId: document.getElementById('r2-access-key').value,
        secretAccessKey: document.getElementById('r2-secret-key').value,
        apiToken: document.getElementById('r2-api-token').value,
        makePublic: document.getElementById('r2-public').checked
      },
      local: {
        enabled: document.getElementById('local-enabled').checked,
        subfolderPerDomain: document.getElementById('local-subfolder').checked,
        saveJson: document.getElementById('local-save-json').checked,
        baseFolder: document.getElementById('local-base-folder').value || 'PageImageSaver'
      },
      receiver: {
        enabled: document.getElementById('receiver-enabled').checked,
        url: document.getElementById('receiver-url').value.trim(),
        token: document.getElementById('receiver-token').value
      },
      retry: {
        enabled: document.getElementById('retry-enabled').checked,
        showNotification: document.getElementById('retry-notifications').checked,
        maxRetries: loadedSettings.retry.maxRetries
      },
      preserveFilenames: document.getElementById('preserve-filenames').checked,
      addMetadata: document.getElementById('add-metadata').checked,
      useDomainFolders: document.getElementById('use-domain-folders').checked,
      maxConcurrentUploads: parseInt(document.getElementById('concurrent-uploads').value, 10),
      minFileSize: Math.round(minFileSizeKB * 1024),
      progressUpdateInterval: loadedSettings.progressUpdateInterval
    };
  }

  function validateReceiverForm(receiver) {
    const errors = PageImageSaverHelpers.validateReceiverSettings(receiver);
    for (const field of ['url', 'token']) {
      document.getElementById(`receiver-${field}-error`).textContent = errors[field] || '';
    }
    if (Object.keys(errors).length) {
      showStatusMessage('Correct the receiver settings before continuing.', 'error');
      return false;
    }
    return true;
  }

  async function saveSettings(useGoldPreset = false) {
    if (!loadedSettings || saveSettingsBtn.disabled) return;
    const current = buildSettingsFromForm();
    const settings = useGoldPreset ? PageImageSaverHelpers.buildGoldCaptureSettings(current) : current;
    if (!validateReceiverForm(settings.receiver)) return;
    setSettingsButtonsDisabled(true);
    try {
      loadedSettings = await settingsRequest({
        action: 'saveUploaderSettings', settings, previous: loadedSettings
      });
      if (useGoldPreset) populateSettingsForm(loadedSettings);
      showStatusMessage(useGoldPreset
        ? 'lingerie_trends gold capture preset applied and saved.' : 'Settings saved successfully!', 'success');
    } catch (error) {
      showStatusMessage(error.message, 'error');
    } finally {
      setSettingsButtonsDisabled(false);
    }
  }

  // Test connection to storage service
  function testConnection() {
    if (!loadedSettings || testConnectionBtn.disabled) return;
    const formSettings = buildSettingsFromForm();
    if (!validateReceiverForm(formSettings.receiver)) return;
    showStatusMessage('Testing connection...', 'info');
    if (formSettings.receiver.enabled) {
      chrome.runtime.sendMessage({action: 'testReceiverConnection', receiver: formSettings.receiver}, response => {
        if (chrome.runtime.lastError || !response) {
          showStatusMessage('Receiver test could not reach the extension worker. Reload the extension and try again.', 'error');
          return;
        }
        showStatusMessage(response.message, response.success ? 'success' : 'error');
      });
      return;
    }

    // Create a temporary test file
    const testBlob = new Blob(['test file content'], { type: 'text/plain' });
    const testFilename = `test-${Date.now()}.txt`;

    const settings = formSettings;
    const useS3 = settings.useS3;
    const useR2ApiToken = settings.r2.useApiToken;
    
    // Validate required fields before testing
    if (useS3) {
      if (!settings.s3.bucketName || !settings.s3.accessKeyId || !settings.s3.secretAccessKey) {
        showStatusMessage('Please fill in all required S3 fields', 'error');
        return;
      }
    } else {
      if (!settings.r2.accountId || !settings.r2.bucketName) {
        showStatusMessage('Please fill in all required R2 fields', 'error');
        return;
      }
      
      if (useR2ApiToken) {
        if (!settings.r2.apiToken) {
          showStatusMessage('Please enter your Cloudflare API token', 'error');
          return;
        }
      } else {
        if (!settings.r2.accessKeyId || !settings.r2.secretAccessKey) {
          showStatusMessage('Please enter your R2 API keys', 'error');
          return;
        }
      }
    }
    
    // Send test request to background script
    chrome.runtime.sendMessage({
      action: 'testConnection',
      settings: settings,
      testFile: {
        blob: testBlob,
        filename: testFilename
      }
    }, (response) => {
      if (chrome.runtime.lastError) {
        showStatusMessage('Could not reach the extension worker.', 'error');
      } else if (response && response.success) {
        showStatusMessage(`Connection successful! File uploaded to: ${response.url}`, 'success');
      } else {
        showStatusMessage(`Connection failed: ${response?.error || 'Unknown error'}`, 'error');
      }
    });
  }
  
  // Add a domain filter
  function addDomainFilter() {
    const domain = newDomainInput.value.trim();
    const minWidth = parseInt(newMinWidthInput.value) || 0;
    const minHeight = parseInt(newMinHeightInput.value) || 0;
    
    if (!domain) {
      showStatusMessage('Please enter a domain name', 'error');
      return;
    }
    
    chrome.storage.sync.get('domainSizeFilters', (result) => {
      if (storageFailed()) return;
      const domainFilters = result.domainSizeFilters || {};
      
      // Add or update the filter
      domainFilters[domain] = {
        minWidth: minWidth,
        minHeight: minHeight
      };
      
      // Save to storage
      chrome.storage.sync.set({ domainSizeFilters: domainFilters }, () => {
        if (storageFailed()) return;
        showStatusMessage(`Filter for ${domain} saved`, 'success');
        
        // Reset input fields
        newDomainInput.value = '';
        newMinWidthInput.value = '50';
        newMinHeightInput.value = '50';
        
        // Reload the table
        loadDomainFiltersTable(domainFilters);
      });
    });
  }
  
  // Remove a domain filter
  function removeDomainFilter(domain) {
    chrome.storage.sync.get('domainSizeFilters', (result) => {
      if (storageFailed()) return;
      const domainFilters = result.domainSizeFilters || {};
      
      // Remove the filter
      delete domainFilters[domain];
      
      // Save to storage
      chrome.storage.sync.set({ domainSizeFilters: domainFilters }, () => {
        if (storageFailed()) return;
        showStatusMessage(`Filter for ${domain} removed`, 'success');
        
        // Reload the table
        loadDomainFiltersTable(domainFilters);
      });
    });
  }
  
  // Clear all domain filters
  function clearDomainFilters() {
    if (confirm('Are you sure you want to clear all domain filters?')) {
      chrome.storage.sync.set({ domainSizeFilters: {} }, () => {
        if (storageFailed()) return;
        showStatusMessage('All domain filters cleared', 'success');
        
        // Reload the table
        loadDomainFiltersTable({});
      });
    }
  }
  
  // Load domain filters table
  function loadDomainFiltersTable(domainFilters) {
    // Clear the table
    domainFiltersTableBody.innerHTML = '';
    
    // Check if there are any filters
    if (Object.keys(domainFilters).length === 0) {
      const row = document.createElement('tr');
      row.innerHTML = `<td colspan="4" style="text-align: center;">No domain filters configured</td>`;
      domainFiltersTableBody.appendChild(row);
      return;
    }
    
    // Add each filter to the table
    for (const domain in domainFilters) {
      const filter = domainFilters[domain];
      const row = document.createElement('tr');
      
      row.innerHTML = `
        <td>${domain}</td>
        <td>${filter.minWidth}</td>
        <td>${filter.minHeight}</td>
        <td class="filter-actions">
          <button class="danger-button remove-filter" data-domain="${domain}">Remove</button>
        </td>
      `;
      
      domainFiltersTableBody.appendChild(row);
    }
    
    // Add event listeners to remove buttons
    const removeButtons = document.querySelectorAll('.remove-filter');
    removeButtons.forEach(button => {
      button.addEventListener('click', (e) => {
        const domain = e.target.dataset.domain;
        removeDomainFilter(domain);
      });
    });
  }
  
  // Load ignored URLs table
  function loadIgnoredUrlsTable(urls) {
    const tbody = document.getElementById('ignored-urls-body');
    tbody.innerHTML = '';

    if (urls.length === 0) {
      const row = document.createElement('tr');
      row.innerHTML = `<td colspan="2" style="text-align: center;">No ignored images</td>`;
      tbody.appendChild(row);
      return;
    }

    urls.forEach(url => {
      const row = document.createElement('tr');
      const displayUrl = url.length > 70 ? url.substring(0, 70) + '...' : url;
      row.innerHTML = `
        <td title="${url}">${displayUrl}</td>
        <td class="filter-actions">
          <button class="danger-button remove-ignored-url" data-url="${url}">Remove</button>
        </td>
      `;
      tbody.appendChild(row);
    });

    tbody.querySelectorAll('.remove-ignored-url').forEach(btn => {
      btn.addEventListener('click', (e) => {
        removeIgnoredUrl(e.target.dataset.url);
      });
    });
  }

  // Remove a single ignored URL
  function removeIgnoredUrl(url) {
    chrome.storage.sync.get('ignoredImageUrls', (result) => {
      if (storageFailed()) return;
      const list = (result.ignoredImageUrls || []).filter(u => u !== url);
      chrome.storage.sync.set({ ignoredImageUrls: list }, () => {
        if (storageFailed()) return;
        showStatusMessage(`Removed ignored URL`, 'success');
        loadIgnoredUrlsTable(list);
      });
    });
  }

  // Clear all ignored URLs
  function clearIgnoredUrls() {
    if (confirm('Are you sure you want to clear all ignored images?')) {
      chrome.storage.sync.set({ ignoredImageUrls: [] }, () => {
        if (storageFailed()) return;
        showStatusMessage('All ignored images cleared', 'success');
        loadIgnoredUrlsTable([]);
      });
    }
  }

  function storageFailed() {
    if (!chrome.runtime.lastError) return false;
    showStatusMessage('Could not access synced preferences. Try again.', 'error');
    return true;
  }

  // Show status message
  function showStatusMessage(message, type = 'info') {
    const alert = document.createElement('div');
    alert.className = `alert alert-${type}`;
    alert.textContent = message;
    statusMessageDiv.replaceChildren(alert);
    
    // Clear message after 5 seconds if it's a success message
    if (type === 'success') {
      setTimeout(() => {
        if (statusMessageDiv.firstElementChild === alert) statusMessageDiv.replaceChildren();
      }, 5000);
    }
  }
});
