'use strict';

function createModelLibraryControls({ dialog, window, library, beforeApply = async () => {} }) {
  async function choose(options, apply) {
    const result = await dialog.showOpenDialog(window(), options);
    if (result.canceled || !result.filePaths?.length) return library().snapshot();
    await beforeApply();
    return apply(library(), result.filePaths);
  }
  return {
    folders: () => choose({ title: 'Add existing model folders', buttonLabel: 'Add model folders',
      properties: ['openDirectory', 'multiSelections'] }, (models, paths) => models.addRoots(paths)),
    files: () => choose({ title: 'Add existing model files', buttonLabel: 'Add model files',
      properties: ['openFile', 'multiSelections'], filters: [{ name: 'Model weights', extensions: ['safetensors', 'gguf', 'pt', 'pth'] }] },
    (models, paths) => models.addFiles(paths)),
    downloads: () => choose({ title: 'Choose where new models download', buttonLabel: 'Use this folder',
      properties: ['openDirectory', 'createDirectory'], defaultPath: library().readConfig().downloadDir },
    (models, paths) => models.setDownloadDir(paths[0])),
    scan: () => library().scan(),
    remove: (selection) => {
      if (!selection || !['folder', 'file'].includes(selection.kind) || typeof selection.path !== 'string') throw new Error('Choose a model location to remove.');
      const config = library().readConfig(), known = selection.kind === 'folder' ? config.roots : config.manualFiles;
      if (!known.includes(selection.path)) throw new Error('That model location is not in this library. Rescan and try again.');
      return selection.kind === 'folder' ? library().removeRoot(selection.path) : library().removeFile(selection.path);
    },
  };
}

module.exports = { createModelLibraryControls };
