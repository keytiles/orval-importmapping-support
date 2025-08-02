import fs from "fs";
import * as url from "@apidevtools/json-schema-ref-parser/dist/lib/util/url.js";
import * as yaml from 'yaml';

//const util = require('util')

/**
 * Private helper field to memorize name of /components/schemas related to processed (resolved) schema files.
 */
let _schemaNamesByImportMappingSchemaFiles = {};

let _findMatchingImportMapping = function(importMappings, file) {
   let matchingEntry = null;
   Object.entries(importMappings).forEach(function(entry) {
      let isMatch = file.url.indexOf(entry[0]) >= 0;
      //console.log(`mapping '${entry[0]}' is match for '${file.url}': ${isMatch}`);
      if (isMatch) {
         matchingEntry = entry;
         return;
      }
   });
   return matchingEntry;
}

/**
 * Creates the function you can use in `input/parserOptions/resolve/file` entry in the Orval config.
 * 
 * @param {Object} importMappings Receives the defined `importMapping` map
 * @returns 
 */
export let createImportMappingAwareFileResolver = function(importMappings) {
   let resolver = {
      order: 1,
      canRead: true,
      read: async function(file, callback, $refs) {
         console.debug(`------------`);
         console.debug(`resolving schema file '${file.url}'...`);
         //console.log(`importMappings: ${util.inspect(importMappings, {showHidden: false, depth: 1, colors: true})}`);
         //console.log(`file: ${file.url}, refs: ${util.inspect($refs, {showHidden: false, depth: 1, colors: true})}`);

         // let's read up the file content
         file = await _enrichWithFileContent(file);
         let fileContent = file.data;

         // we need to know which importMapping this file maps to - if any...
         let mappingEntry = _findMatchingImportMapping(importMappings, file);
         if (mappingEntry !== null) {
            // ok we have a match!
            console.debug(`   matching 'importMapping' entry found: ${mappingEntry}`);
            // let's remove the schemas from the content
            let result = _removeSchemasPathsAndTagsFromContent(file);
            fileContent = result.fileContent;
            //console.log(`content of file ${file.url}:\n---------\n${fileContent}\n---------`);
            // memorize the schemas of this mapping
            _schemaNamesByImportMappingSchemaFiles[mappingEntry[1]] = result.schemaNames;
            //console.debug(`_schemaNamesByImportMappingSchemaFiles: ${util.inspect(_schemaNamesByImportMappingSchemaFiles, {showHidden: false, depth: 1, colors: true})}`);
         } else {
            console.debug(`   'importMapping' entry not found - nothing to do with this schema file`);
         }

         console.debug(`resolving done`);
         console.debug(`------------\n`);

         // time to return the content
         return fileContent;
      }
   }
   return resolver;
}

/**
 * Reads the content of a file described by Orval/FileInfo. It can be both local filesystem file or remote http/https file too.
 * 
 * @param {apidevtools.swagger-parser.FileInfo} fileInfo the file info provided by Orval "input" flow
 * @returns the fileInfo enriched with .data field
 */
let _enrichWithFileContent = async function(fileInfo) {
      console.debug(`   reading content of file '${fileInfo.url}'`);
      if (fileInfo.data) {
         console.debug(`   file content already there - no need to read`);
         return fileInfo;
      }
      try {
         // we need to recognize if the file is a local filesystem file or a remote http file - because we need to load differently then
         let urlStartIndex = fileInfo.url.indexOf('http://');
         if (urlStartIndex < 0) {
            urlStartIndex = fileInfo.url.indexOf('https://');
         }

         if (urlStartIndex >= 0) {
            let url = fileInfo.url.substr(urlStartIndex);
            console.log(`   remote file detected: ${url}`);
            fileInfo.data = await _loadHttpFileContent(url);
            //console.log(`content: ${fileInfo.data}`);            
         } else {
            let path = url.toFileSystemPath(fileInfo.url);
            if (path.endsWith("/") || path.endsWith("\\")) {
               path = path.slice(0, -1);
            }
            let fileContentBuffer = fs.readFileSync(path);
            fileInfo.data = fileContentBuffer.toString('utf-8');
         }

         fileInfo.data = _hack$RefUrlsToBeLikeFileNames(fileInfo.data);

         return fileInfo;
      } catch (err) {
         let msg = `Failed to read content of file '${fileInfo.url}', error was: ${err.message}`;
         console.error(msg);
         throw new Error(msg);
      }
  };

/**
 * This is a hack... It looks Orval does not really like stuff "$ref: 'https://...'" in schema files... 
 * It screws up the lookup key (internally) because it will convert it to a file path by using the
 * current directory path... Instead of keeping the file path which includes the stuff so we need to trick this a bit... We change the value seems like a path by prefixing
 * "/https://...". Ugly, but works for now good enough.
 * 
 * @param {*} content 
 */
let _hack$RefUrlsToBeLikeFileNames = function(content) {
   content = content.replace(/\$ref:\s*'http/g, "$ref: '/http");
   content = content.replace(/\$ref:\s*"http/g, '$ref: "/http');
   return content;
};

/**
 * Helper function to load remote schema files from "http://" or "https://"
 * 
 * @param {string} url the file url
 * @returns 
 */
let _loadHttpFileContent = async function(url) {

   try {
      let response = await fetch(url, { headers: {} });
      console.log(`   GET ${url}, status: ${response.status}`);
      if (response.status >= 200 && response.status < 300) {
         let content = await response.text();
         //console.log(`http content: ${content}`);
         return content;
      } else {
         let msg = `Failed to load content of remote schema file '${url}', http status was: ${response.status}`;
         console.error(msg);
         throw new Error(msg);
      }

   } catch (err) {
      console.error(`Failed to load content of remote schema file '${url}', err was: ${err}`);
      throw err;
   }
}

/**
 * Takes the content of a schema file, parsing it and then removes all `components/schemas`, all `paths` and all `tags` from it.
 * 
 * Basically this is how we prevent Orval to (re)generate again all schema objects in the target which actually we want to skip from the generation and simply
 * replace with imports.
 * 
 * @param {FileInfo} file the content of the schema file
 * @returns {string} returns the modified schema file content
 */
let _removeSchemasPathsAndTagsFromContent = function(file) {

   try {
      let schemaNames = [];

      // let's parse the content as pure YAML
      if (file.url.toLowerCase().indexOf('.yaml') < 0) {
         throw new Error("we only support .yaml schema files for now");
      }
      const parsed = yaml.parse(file.data);
      let components = parsed.components || {};
      if (components.schemas) {
         // memorize the schema entries (keys)
         schemaNames = Object.keys(components.schemas);
         // remove the schema entries
         delete components.schemas;
      }

      delete parsed.paths;
      parsed.paths = {};
      delete parsed.tags;
      
      //console.log(`components: ${util.inspect(components, {showHidden: false, depth: 1, colors: true})}`);

      // if 'components' block became empty, remove that as well
      if (Object.keys(components).length === 0) {
         delete parsed.components;
      }

      // finally, transform back into string
      fileContent = yaml.stringify(parsed);

      return {
         fileContent: fileContent, 
         schemaNames: schemaNames
      };
      
   } catch (error) {
      let msg = `Failed to shrink schema in schema file ${file.url}, error was: ${err.message}`;
      console.error(msg);
      throw new Error(msg);
   }

};


/**
 * Creates a 'hook' function can be used in 'afterAllFilesWrite' hook.
 * 
 * This function iterates through all the generated files and adds 'import' statements to the top of the file
 * which is based on the given import mappings.
 * 
 * @param {Array} fileList as an argument receives a list of paths to all generated files
 */
export let afterFilesGeneratedHookFn = async function(fileList) {
   for (let i=0; i<fileList.length; i++) {
      let filePath = fileList[i];
      let fakeFile = {url: filePath};
      fakeFile = await _enrichWithFileContent(fakeFile);

      let importLines = ["// imports coming from defined immportMapping"];
      Object.entries(_schemaNamesByImportMappingSchemaFiles).forEach(function(entry) {
         importLines.push(`import { ${entry[1].join(", ")} } from '${entry[0]}'`);
      });
      let fileContent = fakeFile.data;
      if (importLines.length > 1) {

         fileContent = importLines.join("\n") + "\n\n" + fakeFile.data;
      }
      

      // console.log(`file: ${filePath}, content: ${fileContent}`);

      // let's write back the file
      try {
         fs.writeFileSync(filePath, fileContent,{encoding:'utf8',flag:'w'});
      } catch(err) {
         console.log(`Failed to write file with amended imports: ${filePath}: ${err.message}`);
         return;
      }
   }
   
}
